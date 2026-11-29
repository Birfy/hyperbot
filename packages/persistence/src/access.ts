import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ApplicationCredential, ApplicationRegistration, AppScope, IssuedApplicationCredential, LocalUser, ServicePrincipal,
  WorkspaceRole } from "@hyperbot/contracts";
import type { ApplicationSubject, AuthorizationPolicy, IdentityProvider } from "@hyperbot/core";
import type { Sqlite } from "./database.js";

export const localOwnerId = "local-owner";
export const localWorkspaceId = "local-workspace";

export interface Principal extends ApplicationSubject {
  scopes: readonly AppScope[];
  credentialId?: string | null;
  requestOrigin?: string | null;
}

export const localAdmin: Principal = { userId: localOwnerId, appId: null, scopes: ["bots", "groups", "connections", "computers", "workspace"] };
export const nativeIdentity: IdentityProvider = {
  resolve: ({ authorization }) => authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined,
};
type CredentialAccess = { id: string; userId: string; appId: string; scopes: string; allowedOrigins: string };
type ApplicationRow = Omit<ApplicationRegistration, "enabled" | "scopes" | "allowedOrigins" | "workspaceId">
  & { enabled: number; scopes: string; allowedOrigins: string; workspaceId: string };
const applicationColumns = "id, name, scopes, enabled, allowed_origins AS allowedOrigins, workspace_id AS workspaceId";
const credentialColumns = "id, application_id AS applicationId, user_id AS userId, label, created_at AS createdAt, revoked_at AS revokedAt";
const subjectColumns = "id, name, principal_kind AS kind, operator_id AS operatorId";
type SubjectRow = Omit<ServicePrincipal, "kind"> & { kind: "user" | "service" };

export function subjectManages(ownerColumn: "runs.owner_id" | "bots.owner_id" | "r.owner_id"): string {
  return `(${ownerColumn} = ? OR EXISTS (SELECT 1 FROM users subject
    WHERE subject.id = ${ownerColumn} AND subject.principal_kind = 'service' AND subject.workspace_removed_at IS NULL AND subject.operator_id = ?))`;
}

export class AccessStore {
  constructor(private db: Sqlite, private policy?: AuthorizationPolicy) {}

  admin(): Principal {
    return this.effectiveScopes(localAdmin, localAdmin.scopes);
  }

  createUser(name: string, workspaceId = localWorkspaceId, role: WorkspaceRole = "member"): LocalUser {
    const user = { id: randomUUID(), name };
    this.db.prepare("INSERT INTO users (id, name, workspace_id, workspace_role) VALUES (?, ?, ?, ?)")
      .run(user.id, user.name, workspaceId, role);
    return user;
  }

  getUser(id: string): LocalUser | undefined {
    const row = this.db.get<SubjectRow>(`SELECT ${subjectColumns} FROM users WHERE id = ?`, id);
    return row && (row.kind === "service" ? { ...row, kind: "service" } : { id: row.id, name: row.name });
  }

  isHuman(id: string): boolean {
    return !!this.db.get("SELECT 1 FROM users WHERE id = ? AND principal_kind = 'user' AND workspace_removed_at IS NULL", id);
  }

  workspaceOf(id: string): string | undefined {
    return this.db.get<{ workspaceId: string }>("SELECT workspace_id AS workspaceId FROM users WHERE id = ? AND workspace_removed_at IS NULL", id)?.workspaceId;
  }

  createServicePrincipal(name: string, operatorId: string | null, workspaceId = localWorkspaceId): ServicePrincipal {
    const subject: ServicePrincipal = { id: randomUUID(), name, kind: "service", operatorId };
    this.db.prepare("INSERT INTO users (id, name, principal_kind, operator_id, workspace_id) VALUES (?, ?, 'service', ?, ?)")
      .run(subject.id, name, operatorId, workspaceId);
    return subject;
  }

  setServiceOperator(id: string, operatorId: string | null): ServicePrincipal | undefined {
    return this.db.get(`UPDATE users SET operator_revision = operator_revision + (operator_id IS NOT ?), operator_id = ?
      WHERE id = ? AND principal_kind = 'service' AND workspace_removed_at IS NULL RETURNING ${subjectColumns}`, operatorId, operatorId, id);
  }

  createApplication(name: string, scopes: AppScope[], allowedOrigins: string[] = [], workspaceId = localWorkspaceId): ApplicationRegistration {
    const app = { id: randomUUID(), name, scopes, allowedOrigins, enabled: true,
      ...(workspaceId !== localWorkspaceId ? { workspaceId } : {}) };
    this.db.prepare("INSERT INTO applications (id, name, scopes, allowed_origins, workspace_id) VALUES (?, ?, ?, ?, ?)")
      .run(app.id, name, JSON.stringify(scopes), JSON.stringify(allowedOrigins), workspaceId);
    return app;
  }

  listApplications(workspaceId?: string): ApplicationRegistration[] {
    return this.db.all<ApplicationRow>(`SELECT ${applicationColumns} FROM applications WHERE (? IS NULL OR workspace_id = ?)
      ORDER BY rowid`, workspaceId ?? null, workspaceId ?? null).map(applicationView);
  }

  setOrigins(appId: string, origins: string[]): ApplicationRegistration | undefined {
    const row = this.db.get<ApplicationRow>(`
      UPDATE applications SET allowed_origins = ? WHERE id = ? RETURNING ${applicationColumns}
    `, JSON.stringify(origins), appId);
    return row && applicationView(row);
  }

  issueCredential(appId: string, userId: string, label: string | null = null): IssuedApplicationCredential | undefined {
    const token = `hb_${randomBytes(32).toString("base64url")}`;
    const credential = { id: randomUUID(), applicationId: appId, userId, label, createdAt: new Date().toISOString(), revokedAt: null };
    const result = this.db.prepare(`
      INSERT INTO app_credentials (id, token_hash, application_id, user_id, label, created_at)
      SELECT ?, ?, a.id, u.id, ?, ? FROM applications a JOIN users u ON u.id = ?
      WHERE a.id = ? AND a.enabled = 1 AND u.workspace_removed_at IS NULL AND a.workspace_id = u.workspace_id
    `).run(credential.id, this.digest(token), label, credential.createdAt, userId, appId);
    return result.changes ? { token, credential } : undefined;
  }

  listCredentials(appId: string): ApplicationCredential[] | undefined {
    if (!this.db.get("SELECT 1 FROM applications WHERE id = ?", appId)) return undefined;
    return this.db.all(`SELECT ${credentialColumns} FROM app_credentials WHERE application_id = ? ORDER BY rowid`, appId);
  }

  revokeCredential(appId: string, credentialId: string): boolean {
    return this.db.prepare(`
      UPDATE app_credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE application_id = ? AND id = ?
    `).run(new Date().toISOString(), appId, credentialId).changes === 1;
  }

  disableApplication(appId: string): boolean {
    return this.db.prepare("UPDATE applications SET enabled = 0 WHERE id = ?").run(appId).changes === 1;
  }

  resolve(token: string, origin?: string): Principal | "origin_not_allowed" | undefined {
    if (!/^hb_[\w-]{43}$/.test(token)) return undefined;
    const entry = this.credentialAccess("token_hash", this.digest(token));
    if (!entry) return undefined;
    if (!permitsOrigin(entry.allowedOrigins, origin)) return "origin_not_allowed";
    return this.effectiveScopes({ userId: entry.userId, appId: entry.appId, credentialId: entry.id, requestOrigin: origin },
      JSON.parse(entry.scopes) as AppScope[]);
  }

  canUse(subject: ApplicationSubject, scope: AppScope): boolean {
    const { appId, userId } = subject;
    return (appId === null ? !!this.workspaceOf(userId) : !!this.activeScopes(appId, userId)?.includes(scope))
      && this.policyAllows(subject, scope);
  }

  canUsePrincipal(principal: Pick<Principal, "userId" | "appId" | "credentialId" | "requestOrigin">, scope: AppScope): boolean {
    if (!principal.credentialId) return this.canUse(principal, scope);
    const entry = this.credentialAccess("id", principal.credentialId);
    return !!entry && entry.appId === principal.appId && entry.userId === principal.userId
      && (JSON.parse(entry.scopes) as AppScope[]).includes(scope) && permitsOrigin(entry.allowedOrigins, principal.requestOrigin)
      && this.policyAllows(principal, scope);
  }

  private effectiveScopes(principal: Omit<Principal, "scopes">, scopes: readonly AppScope[]): Principal {
    return { ...principal, scopes: scopes.filter((scope) => this.policyAllows(principal, scope)) };
  }

  private policyAllows({ userId, appId }: ApplicationSubject, scope: AppScope): boolean {
    try {
      return !this.policy || this.policy.allows({ userId, appId }, scope) === true;
    } catch {
      return false;
    }
  }

  private credentialAccess(column: "id" | "token_hash", key: string): CredentialAccess | undefined {
    return this.db.get(`
      SELECT c.id, c.user_id AS userId, a.id AS appId, a.scopes, a.allowed_origins AS allowedOrigins
      FROM app_credentials c JOIN applications a ON a.id = c.application_id JOIN users u ON u.id = c.user_id
      WHERE c.${column} = ? AND c.revoked_at IS NULL AND a.enabled = 1 AND u.workspace_removed_at IS NULL AND a.workspace_id = u.workspace_id
    `, key);
  }

  private activeScopes(id: string, userId: string): AppScope[] | undefined {
    const app = this.db.get<{ scopes: string }>(`SELECT a.scopes FROM applications a JOIN users u ON u.workspace_id = a.workspace_id
      WHERE a.id = ? AND a.enabled = 1 AND u.id = ? AND u.workspace_removed_at IS NULL`, id, userId);
    return app && JSON.parse(app.scopes) as AppScope[];
  }

  private digest(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}

function applicationView({ workspaceId, ...row }: ApplicationRow): ApplicationRegistration {
  return { ...row, ...(workspaceId === localWorkspaceId ? {} : { workspaceId }), enabled: row.enabled === 1, scopes: JSON.parse(row.scopes) as AppScope[],
    allowedOrigins: JSON.parse(row.allowedOrigins) as string[] };
}

export function permitsOrigin(serialized: string, origin: string | null | undefined): boolean {
  const allowed = JSON.parse(serialized) as string[];
  return !allowed.length || (typeof origin === "string" && allowed.includes(origin));
}
