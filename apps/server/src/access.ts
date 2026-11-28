import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Application, AppScope, LocalUser } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

export const localOwnerId = "local-owner";

export interface Principal {
  userId: string;
  appId: string | null;
  scopes: readonly AppScope[];
}

export const localAdmin: Principal = { userId: localOwnerId, appId: null, scopes: ["bots", "groups", "connections", "computers"] };

export class AccessStore {
  constructor(private db: Sqlite) {}

  createUser(name: string): LocalUser {
    const user = { id: randomUUID(), name };
    this.db.prepare("INSERT INTO users VALUES (?, ?)").run(user.id, user.name);
    return user;
  }

  getUser(id: string): LocalUser | undefined {
    return this.db.get("SELECT id, name FROM users WHERE id = ?", id);
  }

  createApplication(name: string, scopes: AppScope[]): Application {
    const app = { id: randomUUID(), name, scopes };
    this.db.prepare("INSERT INTO applications (id, name, scopes) VALUES (?, ?, ?)").run(app.id, name, JSON.stringify(scopes));
    return app;
  }

  issueCredential(appId: string, userId: string): string | undefined {
    if (!this.getUser(userId) || !this.activeScopes(appId)) return undefined;
    const token = `hb_${randomBytes(32).toString("base64url")}`;
    this.db.prepare("INSERT INTO app_credentials VALUES (?, ?, ?)").run(this.digest(token), appId, userId);
    return token;
  }

  disableApplication(appId: string): boolean {
    return this.db.prepare("UPDATE applications SET enabled = 0 WHERE id = ?").run(appId).changes === 1;
  }

  resolve(token: string): Principal | undefined {
    if (!/^hb_[\w-]{43}$/.test(token)) return undefined;
    const entry = this.db.get<{ userId: string; appId: string }>(`
      SELECT user_id AS userId, application_id AS appId FROM app_credentials WHERE token_hash = ?
    `, this.digest(token));
    if (!entry) return undefined;
    const scopes = this.activeScopes(entry.appId);
    return scopes ? { ...entry, scopes } : undefined;
  }

  canUse(appId: string | null, scope: AppScope): boolean {
    return appId === null || !!this.activeScopes(appId)?.includes(scope);
  }

  private activeScopes(id: string): AppScope[] | undefined {
    const app = this.db.get<{ scopes: string }>("SELECT scopes FROM applications WHERE id = ? AND enabled = 1", id);
    return app && JSON.parse(app.scopes) as AppScope[];
  }

  private digest(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}
