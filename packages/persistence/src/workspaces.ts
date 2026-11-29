import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AcceptedWorkspaceInvitation, ArtifactShare, BotShare, IssuedWorkspaceInvitation, Workspace, WorkspaceInvitation, WorkspaceMember,
  WorkspaceProfile, WorkspaceRole } from "@hyperbot/contracts";
import { localOwnerId, permitsOrigin, type AccessStore } from "./access.js";
import type { Sqlite } from "./database.js";

type InvitationRow = Omit<WorkspaceInvitation, "expiresAt" | "status"> & { expiresAt: number; acceptedBy: string | null; revokedAt: string | null };
const shareColumns = "id, artifact_id AS artifactId, application_id AS applicationId, user_id AS userId, granted_at AS grantedAt";
const botShareColumns = "id, bot_id AS botId, application_id AS applicationId, user_id AS userId, granted_at AS grantedAt";
const invitationColumns = `i.id, i.workspace_id AS workspaceId, i.application_id AS applicationId, i.name, i.role,
  i.expires_at AS expiresAt, i.accepted_by AS acceptedBy, i.revoked_at AS revokedAt`;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

function invitationView({ expiresAt, acceptedBy, revokedAt, ...invitation }: InvitationRow, now: number): WorkspaceInvitation {
  const status = acceptedBy ? "accepted" : revokedAt ? "revoked" : expiresAt <= now ? "expired" : "pending";
  return { ...invitation, expiresAt: new Date(expiresAt).toISOString(), status };
}

export class WorkspaceStore {
  constructor(private db: Sqlite, private access: AccessStore) {}

  create(name: string): Workspace {
    const workspace = { id: randomUUID(), name };
    this.db.prepare("INSERT INTO workspaces VALUES (?, ?)").run(workspace.id, name);
    return workspace;
  }

  get(id: string): Workspace | undefined {
    return this.db.get("SELECT id, name FROM workspaces WHERE id = ?", id);
  }

  list(): Workspace[] {
    return this.db.all("SELECT id, name FROM workspaces ORDER BY rowid");
  }

  profile(userId: string): WorkspaceProfile | undefined {
    return this.db.get(`SELECT w.id, w.name, u.workspace_role AS role FROM users u JOIN workspaces w ON w.id = u.workspace_id
      WHERE u.id = ? AND u.workspace_removed_at IS NULL`, userId);
  }

  members(workspaceId: string): WorkspaceMember[] {
    return this.db.all(`SELECT id, name, principal_kind AS kind, workspace_role AS role, workspace_removed_at AS removedAt
      FROM users WHERE workspace_id = ? ORDER BY rowid`, workspaceId);
  }

  invite(workspaceId: string, applicationId: string, name: string, role: WorkspaceRole, issuer: string): IssuedWorkspaceInvitation | undefined {
    const token = `hbi_${randomBytes(32).toString("base64url")}`;
    const id = randomUUID();
    const expiresAt = Date.now() + 86_400_000;
    const write = this.db.prepare(`INSERT INTO workspace_invitations (id, token_hash, workspace_id, application_id, name, role, expires_at, issued_by)
      SELECT ?, ?, workspace_id, id, ?, ?, ?, ? FROM applications WHERE id = ? AND workspace_id = ? AND enabled = 1`)
      .run(id, digest(token), name, role, expiresAt, issuer, applicationId, workspaceId);
    return write.changes ? { token, invitation: invitationView({
      id, workspaceId, applicationId, name, role, expiresAt, acceptedBy: null, revokedAt: null,
    }, Date.now()) } : undefined;
  }

  invitations(workspaceId: string): WorkspaceInvitation[] {
    const now = Date.now();
    return this.db.all<InvitationRow>(`SELECT ${invitationColumns} FROM workspace_invitations i
      WHERE workspace_id = ? ORDER BY rowid DESC LIMIT 100`, workspaceId).map((row) => invitationView(row, now));
  }

  revoke(workspaceId: string, id: string): boolean {
    return !!this.db.prepare(`UPDATE workspace_invitations SET revoked_at = COALESCE(revoked_at, ?)
      WHERE id = ? AND workspace_id = ? AND accepted_by IS NULL`).run(new Date().toISOString(), id, workspaceId).changes;
  }

  accept(token: string, origin?: string): AcceptedWorkspaceInvitation | "origin_not_allowed" | undefined {
    if (!/^hbi_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return this.db.transaction(() => {
      const row = this.db.get<InvitationRow & { allowedOrigins: string }>(`SELECT ${invitationColumns}, a.allowed_origins AS allowedOrigins
        FROM workspace_invitations i JOIN applications a ON a.id = i.application_id
        JOIN users issuer ON issuer.id = i.issued_by
        WHERE i.token_hash = ? AND i.accepted_by IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?
          AND a.enabled = 1 AND a.workspace_id = i.workspace_id AND issuer.workspace_removed_at IS NULL`, digest(token), Date.now());
      if (!row) return undefined;
      if (!permitsOrigin(row.allowedOrigins, origin)) return "origin_not_allowed";
      const user = this.access.createUser(row.name, row.workspaceId, row.role);
      const credential = this.access.issueCredential(row.applicationId, user.id, "Workspace invitation");
      if (!credential) throw new Error("Invitation credential could not be issued");
      this.db.prepare("UPDATE workspace_invitations SET accepted_by = ? WHERE id = ?").run(user.id, row.id);
      return { user, workspace: { ...this.get(row.workspaceId)!, role: row.role }, ...credential };
    });
  }

  removeMember(workspaceId: string, userId: string): boolean {
    if (userId === localOwnerId) return false;
    const at = new Date().toISOString();
    const updated = this.db.prepare(`UPDATE users SET workspace_removed_at = COALESCE(workspace_removed_at, ?)
      WHERE id = ? AND workspace_id = ?`).run(at, userId, workspaceId);
    if (!updated.changes) return false;
    this.db.prepare("UPDATE workspace_invitations SET revoked_at = ? WHERE issued_by = ? AND accepted_by IS NULL AND revoked_at IS NULL")
      .run(at, userId);
    return true;
  }

  shareArtifact(workspaceId: string, artifactId: string, applicationId: string, userId: string): ArtifactShare | undefined {
    return this.db.transaction(() => {
      if (!this.validRecipient(workspaceId, applicationId, userId, true)) return undefined;
      this.db.prepare(`INSERT INTO artifact_shares (id, artifact_id, application_id, user_id, granted_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(randomUUID(), artifactId, applicationId, userId, new Date().toISOString());
      return this.db.get(`SELECT ${shareColumns} FROM artifact_shares WHERE artifact_id = ? AND application_id = ? AND user_id = ?
        AND revoked_at IS NULL`, artifactId, applicationId, userId);
    });
  }

  artifactShares(artifactId: string): ArtifactShare[] {
    return this.db.all(`SELECT ${shareColumns} FROM artifact_shares WHERE artifact_id = ? AND revoked_at IS NULL ORDER BY rowid`, artifactId);
  }

  revokeArtifactShare(artifactId: string, id: string): boolean {
    return !!this.db.prepare("UPDATE artifact_shares SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND artifact_id = ?")
      .run(new Date().toISOString(), id, artifactId).changes;
  }

  canReadSharedArtifact(artifactId: string, applicationId: string, userId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM artifact_shares WHERE artifact_id = ? AND application_id = ? AND user_id = ?
      AND revoked_at IS NULL`, artifactId, applicationId, userId);
  }

  sharedArtifactIds(applicationId: string, userId: string): string[] {
    return this.db.all<{ id: string }>(`SELECT artifact_id AS id FROM artifact_shares
      WHERE application_id = ? AND user_id = ? AND revoked_at IS NULL ORDER BY rowid DESC LIMIT 100`, applicationId, userId)
      .map(({ id }) => id);
  }

  shareBot(workspaceId: string, botId: string, applicationId: string, userId: string): BotShare | undefined {
    return this.db.transaction(() => {
      if (!this.validRecipient(workspaceId, applicationId, userId, false)) return undefined;
      this.db.prepare(`INSERT INTO bot_shares (id, bot_id, application_id, user_id, granted_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(randomUUID(), botId, applicationId, userId, new Date().toISOString());
      return this.db.get(`SELECT ${botShareColumns} FROM bot_shares WHERE bot_id = ? AND application_id = ? AND user_id = ?
        AND revoked_at IS NULL`, botId, applicationId, userId);
    });
  }

  botShares(botId: string): BotShare[] {
    return this.db.all(`SELECT ${botShareColumns} FROM bot_shares WHERE bot_id = ? AND revoked_at IS NULL ORDER BY rowid`, botId);
  }

  revokeBotShare(botId: string, id: string): BotShare | undefined {
    return this.db.get(`UPDATE bot_shares SET revoked_at = COALESCE(revoked_at, ?)
      WHERE id = ? AND bot_id = ? RETURNING ${botShareColumns}`, new Date().toISOString(), id, botId);
  }

  canUseSharedBot(botId: string, applicationId: string, userId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM bot_shares WHERE bot_id = ? AND application_id = ? AND user_id = ?
      AND revoked_at IS NULL`, botId, applicationId, userId);
  }

  private validRecipient(workspaceId: string, applicationId: string, userId: string, groupsAllowed: boolean): boolean {
    return !!this.db.get(`SELECT 1 FROM users u JOIN applications a ON a.workspace_id = u.workspace_id
      WHERE u.workspace_id = ? AND u.id = ? AND u.workspace_removed_at IS NULL AND a.id = ? AND a.enabled = 1
        AND EXISTS (SELECT 1 FROM json_each(a.scopes) WHERE value = 'bots' OR (? AND value = 'groups'))`,
    workspaceId, userId, applicationId, Number(groupsAllowed));
  }
}
