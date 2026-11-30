import { createHash, randomUUID } from "node:crypto";
import type { AppConnection, ConnectionGrant, ConnectionLinkStatus, ToolDefinition } from "@hyperbot/contracts";
import type { ConnectorAccount, ToolScope } from "@hyperbot/core";
import type { Principal } from "./access.js";
import type { Sqlite } from "./database.js";

export type AccountRecord = ConnectorAccount;

export interface LinkRecord {
  id: string;
  userId: string;
  appId: string | null;
  credentialId: string | null;
  requestOrigin: string | null;
  toolkit: string;
  authConfigId: string;
  remoteId: string;
  expiresAt: number;
  completedAt: string | null;
}

export interface GrantRecord extends ConnectionGrant {
  definition: ToolDefinition;
}

type GrantRow = Omit<GrantRecord, "effect" | "definition" | "fixedArguments"> & {
  definition: string; fixedArguments: string;
};
const accountColumns = `id, owner_id AS userId, toolkit, auth_config_id AS authConfigId, remote_account_id AS remoteId,
  status, connected_at AS connectedAt`;
const grantColumns = `g.id, g.connection_id AS connectionId, g.bot_id AS botId, g.group_id AS groupId, g.tool_slug AS tool,
  g.definition, g.fixed_arguments AS fixedArguments`;

export class ConnectionStore {
  constructor(private db: Sqlite) {}

  saveLink(id: string, state: string, principal: Principal, toolkit: string, authConfigId: string,
           remoteId: string, expiresAt: number): void {
    this.db.prepare(`
      INSERT INTO connector_links (id, state_hash, owner_id, application_id, toolkit, auth_config_id, remote_account_id, expires_at,
        credential_id, request_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, this.digest(state), principal.userId, principal.appId, toolkit, authConfigId, remoteId, expiresAt,
      principal.credentialId ?? null, principal.requestOrigin ?? null);
  }

  link(state: string): LinkRecord | undefined {
    return this.db.get(`
      SELECT id, owner_id AS userId, application_id AS appId, toolkit, auth_config_id AS authConfigId,
        remote_account_id AS remoteId, expires_at AS expiresAt, completed_at AS completedAt,
        credential_id AS credentialId, request_origin AS requestOrigin
      FROM connector_links WHERE state_hash = ?
    `, this.digest(state));
  }

  linkStatus(id: string, principal: Principal): ConnectionLinkStatus | undefined {
    const link = this.db.get<{ expiresAt: number; completedAt: string | null; connectionId: string | null;
      accountStatus: AppConnection["status"] | null }>(`
      SELECT l.expires_at AS expiresAt, l.completed_at AS completedAt, c.id AS connectionId, c.status AS accountStatus
      FROM connector_links l LEFT JOIN connector_accounts c ON c.remote_account_id = l.remote_account_id
        AND c.owner_id = l.owner_id AND c.toolkit = l.toolkit AND c.auth_config_id = l.auth_config_id
      WHERE l.id = ? AND l.owner_id = ? AND l.application_id IS ?
    `, id, principal.userId, principal.appId);
    if (!link) return undefined;
    if (link.completedAt && link.connectionId && link.accountStatus) {
      return { status: link.accountStatus, connectionId: link.connectionId };
    }
    return { status: link.expiresAt <= Date.now() ? "expired" : "pending" };
  }

  activateLink(link: LinkRecord): boolean {
    return this.db.transaction(() => {
      const current = this.db.get<{ completedAt: string | null }>(
        "SELECT completed_at AS completedAt FROM connector_links WHERE id = ? AND expires_at > ?", link.id, Date.now(),
      );
      if (!current) return false;
      if (current.completedAt) return true;
      const prior = this.db.get<AccountRecord>(`SELECT ${accountColumns} FROM connector_accounts WHERE remote_account_id = ?`, link.remoteId);
      if (prior && (prior.status === "revoked" || prior.userId !== link.userId || prior.toolkit !== link.toolkit
        || prior.authConfigId !== link.authConfigId)) return false;
      const at = new Date().toISOString();
      if (!prior) this.db.prepare(`
        INSERT INTO connector_accounts VALUES (?, ?, ?, ?, ?, 'active', ?)
      `).run(randomUUID(), link.userId, link.toolkit, link.authConfigId, link.remoteId, at);
      this.db.prepare("UPDATE connector_links SET completed_at = ? WHERE id = ?").run(at, link.id);
      return true;
    });
  }

  account(id: string): AccountRecord | undefined {
    return this.db.get(`SELECT ${accountColumns} FROM connector_accounts WHERE id = ?`, id);
  }

  list(userId: string): AppConnection[] {
    return this.db.all<Omit<AppConnection, "remoteRevocation"> & { confirmedAt: string | null }>(`
      SELECT a.id, a.toolkit, a.status, a.connected_at AS connectedAt, r.confirmed_at AS confirmedAt
      FROM connector_accounts a LEFT JOIN connector_revocation_receipts r ON r.connection_id = a.id
      WHERE a.owner_id = ? ORDER BY a.rowid
    `, userId).map(({ confirmedAt, ...account }) => account.status === "revoked"
      ? { ...account, remoteRevocation: confirmedAt ? "confirmed" : "pending" } : account);
  }

  revoke(id: string): void {
    // The Store commits these changes together with affected runs and pending actions.
    this.db.prepare("UPDATE connector_accounts SET status = 'revoked' WHERE id = ?").run(id);
    this.db.prepare("UPDATE connector_grants SET enabled = 0 WHERE connection_id = ?").run(id);
    this.db.prepare(`
      UPDATE connector_links SET expires_at = 0 WHERE remote_account_id =
        (SELECT remote_account_id FROM connector_accounts WHERE id = ?)
    `).run(id);
  }

  remoteRevocationConfirmed(id: string): boolean {
    return !!this.db.get("SELECT 1 FROM connector_revocation_receipts WHERE connection_id = ?", id);
  }

  confirmRemoteRevocation(id: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO connector_revocation_receipts (connection_id, confirmed_at)
      SELECT id, ? FROM connector_accounts WHERE id = ? AND status = 'revoked'
    `).run(new Date().toISOString(), id);
  }

  registerGrant(connectionId: string, botId: string, groupId: string | null, definition: ToolDefinition,
                fixedArguments: Record<string, string>, remoteTool = definition.name): ConnectionGrant | undefined {
    const grant = { id: randomUUID(), connectionId, botId, groupId, tool: remoteTool,
      effect: definition.effect as ConnectionGrant["effect"], fixedArguments };
    const write = this.db.prepare(`
      INSERT INTO connector_grants (id, connection_id, bot_id, group_id, tool_slug, definition, fixed_arguments)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(grant.id, connectionId, botId, groupId, grant.tool, JSON.stringify(definition), JSON.stringify(fixedArguments));
    return write.changes ? grant : undefined;
  }

  grants(connectionId: string): ConnectionGrant[] {
    return this.db.all<GrantRow>(`
      SELECT ${grantColumns} FROM connector_grants g WHERE g.connection_id = ? AND g.enabled = 1 ORDER BY g.rowid
    `, connectionId).map((row) => {
      const { definition: _definition, ...grant } = this.decode(row);
      return grant;
    });
  }

  removeGrant(connectionId: string, grantId: string): boolean {
    return this.db.prepare("UPDATE connector_grants SET enabled = 0 WHERE id = ? AND connection_id = ? AND enabled = 1")
      .run(grantId, connectionId).changes === 1;
  }

  scopedGrants(scope: ToolScope): GrantRecord[] {
    return this.db.all<GrantRow>(`
      SELECT ${grantColumns} FROM connector_grants g JOIN connector_accounts a ON a.id = g.connection_id
      JOIN users owner ON owner.id = a.owner_id
      WHERE g.enabled = 1 AND a.status = 'active' AND owner.workspace_removed_at IS NULL AND g.bot_id = ? AND (
        (g.group_id IS NULL AND ? IS NULL AND a.owner_id = ?) OR
        (g.group_id = ? AND EXISTS (SELECT 1 FROM conversation_members m WHERE m.conversation_id = g.group_id
          AND m.kind = 'user' AND m.member_id = a.owner_id AND m.left_at IS NULL))
      ) ORDER BY g.rowid
    `, scope.botId, scope.groupId, scope.userId, scope.groupId).map((row) => this.decode(row));
  }

  private decode(row: GrantRow): GrantRecord {
    const definition = JSON.parse(row.definition) as ToolDefinition;
    return { ...row, definition, effect: definition.effect as ConnectionGrant["effect"],
      fixedArguments: JSON.parse(row.fixedArguments) as Record<string, string> };
  }

  private digest(state: string): string {
    return createHash("sha256").update(state).digest("hex");
  }
}
