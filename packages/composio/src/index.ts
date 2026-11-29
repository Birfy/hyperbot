import { Composio } from "@composio/core";
import { Ajv } from "ajv";
import type { ConnectorAccount, ConnectorTransport } from "@hyperbot/core";

export class ComposioSdkTransport implements ConnectorTransport {
  readonly triggerUpsertBinding = "composio-trigger-upsert-v1";
  private client: Composio;

  constructor(apiKey: string) {
    process.env.TELEMETRY_DISABLED ??= "true";
    this.client = new Composio({ apiKey });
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
      connectedAccounts: { [account.toolkit]: [account.remoteId] }, sessionPreset: "direct_tools",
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
