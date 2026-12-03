import { Composio } from "@composio/core";
import { Ajv } from "ajv";
import type { ConnectorAccount, ConnectorTransport } from "@hyperbot/core";
import { publicConnectorAuthConfigId } from "@hyperbot/persistence/connector-gateway";

import { toolkitCatalogFile, type CatalogToolkit } from "./catalog-cache.js";

export class ComposioSdkTransport implements ConnectorTransport {
  readonly triggerUpsertBinding = "composio-trigger-upsert-v1";
  private client: Composio;
  private readonly catalogFile?: ReturnType<typeof toolkitCatalogFile>;
  private restoreCatalog?: Promise<void>;
  private catalog?: CatalogToolkit[];
  private refreshCatalog?: Promise<CatalogToolkit[]>;
  private catalogExpiresAt = 0;
  private catalogRetryAt = 0;
  private authPending = new Map<string, Promise<string | undefined>>();
  private toolCatalog = new Map<string, { expiresAt: number; value: Promise<string[]> }>();

  constructor(apiKey: string, { catalogPath }: { catalogPath?: string } = {}) {
    process.env.TELEMETRY_DISABLED ??= "true";
    this.client = new Composio({ apiKey });
    if (catalogPath) this.catalogFile = toolkitCatalogFile(catalogPath, apiKey);
  }

  async listToolkits({ fresh = false }: { fresh?: boolean } = {}): Promise<CatalogToolkit[]> {
    if (this.catalogFile) {
      this.restoreCatalog ??= this.catalogFile.load().then((items) => { this.catalog = items; });
      await this.restoreCatalog;
    }
    if (fresh || !this.catalog) return this.freshCatalog();
    if (Date.now() >= this.catalogExpiresAt && Date.now() >= this.catalogRetryAt) {
      void this.freshCatalog().catch(() => {});
    }
    return this.catalog;
  }

  private freshCatalog(): Promise<CatalogToolkit[]> {
    if (this.refreshCatalog) return this.refreshCatalog;
    if (this.catalog && this.catalogExpiresAt > Date.now()) return Promise.resolve(this.catalog);
    this.refreshCatalog = this.fetchToolkits().then(async (items) => {
      this.catalog = items;
      this.catalogExpiresAt = Date.now() + 300_000;
      await this.catalogFile?.save(items);
      return items;
    }).catch((error: unknown) => {
      this.catalogRetryAt = Date.now() + 30_000;
      throw error;
    }).finally(() => { this.refreshCatalog = undefined; });
    return this.refreshCatalog;
  }

  private async fetchToolkits(): Promise<CatalogToolkit[]> {
    const items = new Map<string, CatalogToolkit>();
    const signal = AbortSignal.timeout(20_000);
    let cursor: string | undefined;
    do {
      const page = await this.client.getClient().toolkits.list({ limit: 1000, cursor, sort_by: "alphabetically" }, { signal });
      for (const item of page.items) items.set(item.slug, { slug: item.slug, name: item.name, noAuth: item.no_auth === true });
      if (cursor && page.next_cursor === cursor) throw new Error("Composio did not advance the toolkit cursor");
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return [...items.values()];
  }

  listToolkitTools(toolkit: string, authConfigId?: string): Promise<string[]> {
    const scope = JSON.stringify([toolkit, authConfigId]);
    const cached = this.toolCatalog.get(scope);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    for (const [key, entry] of this.toolCatalog) if (entry.expiresAt <= Date.now()) this.toolCatalog.delete(key);
    const value = this.fetchToolkitTools(toolkit, authConfigId).catch((error: unknown) => {
      if (this.toolCatalog.get(scope)?.value === value) this.toolCatalog.delete(scope);
      throw error;
    });
    this.toolCatalog.set(scope, { value, expiresAt: Date.now() + 60_000 });
    return value;
  }

  private async fetchToolkitTools(toolkit: string, authConfigId?: string): Promise<string[]> {
    const tools = new Set<string>();
    const signal = AbortSignal.timeout(20_000);
    let cursor: string | undefined;
    do {
      const page = await this.client.getClient().tools.list({ toolkit_slug: toolkit, limit: 100, cursor,
        ...(authConfigId && authConfigId !== publicConnectorAuthConfigId && { auth_config_ids: [authConfigId] }),
      }, { signal });
      for (const tool of page.items) if (tool.toolkit.slug === toolkit) tools.add(tool.slug);
      if (cursor && page.next_cursor === cursor) throw new Error("Composio did not advance the tool cursor");
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return [...tools].sort();
  }

  resolveToolkitAuth(toolkit: string): Promise<string | undefined> {
    const pending = this.authPending.get(toolkit);
    if (pending) return pending;
    const task = this.resolveAuth(toolkit).finally(() => this.authPending.delete(toolkit));
    this.authPending.set(toolkit, task);
    return task;
  }

  private async resolveAuth(toolkit: string): Promise<string | undefined> {
    const entry = (await this.listToolkits({ fresh: true })).find(({ slug }) => slug === toolkit);
    if (!entry) return undefined;
    if (entry.noAuth) return publicConnectorAuthConfigId;
    const signal = AbortSignal.timeout(15_000);
    const existing = await this.client.authConfigs.list({ toolkit, limit: 100 }, { signal });
    const enabled = existing.items.filter((item) => item.toolkit.slug === toolkit && item.status === "ENABLED");
    const configured = enabled.find(({ isComposioManaged }) => isComposioManaged) ?? enabled[0];
    if (configured) return configured.id;
    const details = await this.client.toolkits.get(toolkit, { signal });
    if (!details.composioManagedAuthSchemes?.length && !details.composioManagedAuth?.length) return undefined;
    const requestOptions = { signal, maxRetries: 0 };
    return (await this.client.authConfigs.create(toolkit, { type: "use_composio_managed_auth" }, requestOptions)).id;
  }

  async link(userId: string, config: string, callbackUrl: string) {
    const result = await this.client.connectedAccounts.link(userId, config, { callbackUrl, allowMultiple: true },
      { signal: AbortSignal.timeout(12_000) });
    if (!result.id || !result.redirectUrl) throw new Error("Composio login link unavailable");
    return { remoteId: result.id, url: result.redirectUrl };
  }

  async isActive({ userId, toolkit, authConfigId, remoteId }: Pick<ConnectorAccount, "userId" | "toolkit" | "authConfigId" | "remoteId">) {
    const signal = AbortSignal.timeout(12_000);
    // The retrieve response does not identify the owner. Use a user-filtered list.
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const list = await this.client.connectedAccounts.list({
        userIds: [userId], toolkitSlugs: [toolkit], authConfigIds: [authConfigId], statuses: ["ACTIVE"], limit: 100, cursor,
      }, { signal });
      if (list.items.some((account) => account.id === remoteId && account.toolkit.slug === toolkit
        && account.authConfig.id === authConfigId && account.status === "ACTIVE" && !account.isDisabled)) return true;
      if (!list.nextCursor || list.nextCursor === cursor) break;
      cursor = list.nextCursor;
    }
    return false;
  }

  async disableAccount(id: string): Promise<void> {
    await this.client.connectedAccounts.disable(id, { signal: AbortSignal.timeout(12_000) });
  }

  async loadTool(slug: string) {
    const tool = await this.client.tools.getRawComposioToolBySlug(slug, undefined, { signal: AbortSignal.timeout(12_000) });
    if (tool.slug !== slug || !tool.inputParameters || !tool.toolkit?.slug) throw new Error("Composio tool schema is unavailable");
    return { toolkit: tool.toolkit.slug, description: tool.description || tool.name, parameters: tool.inputParameters };
  }

  async execute(account: ConnectorAccount, tool: string, input: Record<string, unknown>, signal: AbortSignal,
                stillAuthorized: () => boolean) {
    const session = await this.client.sessions.create(account.userId, {
      toolkits: [account.toolkit], tools: { [account.toolkit]: [tool] },
      ...(account.authConfigId !== publicConnectorAuthConfigId && { connectedAccounts: { [account.toolkit]: [account.remoteId] } }),
      sessionPreset: "direct_tools",
      manageConnections: false, sandbox: { enable: false },
    }, { signal });
    const sessions = this.client.getClient().toolRouter.session;
    try {
      signal.throwIfAborted();
      if (!stillAuthorized()) throw new Error("Connection permission was removed");
      // The session already pins one account. The execution selector requires Composio's multi-account feature.
      const result = await sessions.execute(session.sessionId, {
        tool_slug: tool, arguments: input,
      }, { signal, maxRetries: 0 });
      if (result.result_type !== "completed") throw new Error("Composio tool did not complete");
      return result.data;
    } finally {
      void sessions.delete(session.sessionId, { signal: AbortSignal.timeout(3_000), maxRetries: 0 }).catch(() => {});
    }
  }

  async createTrigger(account: ConnectorAccount, slug: string, config: Record<string, unknown>, stillAuthorized: () => boolean) {
    const signal = AbortSignal.timeout(12_000);
    const type = await this.client.triggers.getType(slug, { signal });
    if (!type.config || !new Ajv({ strict: false }).validate(type.config, config)) throw new Error("Invalid trigger configuration");
    if (!stillAuthorized()) throw new Error("Connection permission was removed");
    const result = await this.client.triggers.create(account.userId, slug, {
      connectedAccountId: account.remoteId, triggerConfig: config,
    }, { signal });
    return result.triggerId;
  }

  async disableTrigger(id: string): Promise<void> {
    await this.client.triggers.disable(id, { signal: AbortSignal.timeout(12_000) });
  }

  async verifyEvent(raw: Uint8Array, headers: Record<string, string | string[] | undefined>, secret: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const result = await this.client.triggers.parse({ body: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), headers }, {
      verifySecret: secret, tolerance: 300, maxBodyBytes: 256_000,
    });
    signal?.throwIfAborted();
    const event = result.payload;
    const account = event.metadata.connectedAccount;
    if (!event.payload || account.status !== "ACTIVE" || event.userId !== account.userId) return undefined;
    const timestamp = "timestamp" in result.rawPayload ? result.rawPayload.timestamp : undefined;
    const occurredAt = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
    return { triggerId: event.metadata.id, triggerSlug: event.triggerSlug, accountId: account.id,
      userId: account.userId, authConfigId: account.authConfigId, payload: event.payload,
      ...(Number.isFinite(occurredAt) ? { occurredAt } : {}) };
  }
}
