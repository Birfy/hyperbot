import { createHash } from "node:crypto";
import { Composio } from "@composio/core";
import { Ajv } from "ajv";
import type { ConnectorToolkit, ToolDefinition } from "@hyperbot/contracts";
import type { BoundTool, ConnectorTransport, ScopedToolProvider, ToolContext, ToolResult, ToolScope } from "@hyperbot/core";
import type { AccountRecord, GrantRecord } from "./connections.js";
import type { Store } from "./store.js";
import { isObject } from "./http.js";

interface ToolkitPolicy {
  authConfigId: string;
  tools: Record<string, "read" | "write">;
  triggers: string[];
}
export type ConnectorPolicy = ReadonlyMap<string, ToolkitPolicy>;
export type { VerifiedTriggerEvent } from "@hyperbot/core";

const slugPattern = /^[A-Z][A-Z0-9_]{0,63}$/;

export function readConnectorPolicy(input: string): ConnectorPolicy {
  const data: unknown = JSON.parse(input);
  if (!isObject(data) || !Object.keys(data).length) throw new Error("Configure one or more Composio toolkits");
  const policy = new Map<string, ToolkitPolicy>();
  for (const [slug, value] of Object.entries(data)) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(slug) || !isObject(value)
      || typeof value.authConfigId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value.authConfigId)
      || !isObject(value.tools) || (value.triggers !== undefined && !Array.isArray(value.triggers))) {
      throw new Error("Invalid Composio toolkit configuration");
    }
    const tools: ToolkitPolicy["tools"] = {};
    for (const [name, effect] of Object.entries(value.tools)) {
      if (!slugPattern.test(name) || !name.startsWith(`${slug.toUpperCase()}_`) || effect !== "read" && effect !== "write") {
        throw new Error("Invalid Composio tool policy");
      }
      tools[name] = effect;
    }
    const triggers = value.triggers ?? [];
    if (!triggers.every((v): v is string => typeof v === "string" && slugPattern.test(v) && v.startsWith(`${slug.toUpperCase()}_`))) {
      throw new Error("Invalid Composio trigger policy");
    }
    policy.set(slug, { authConfigId: value.authConfigId, tools, triggers: [...new Set(triggers)] });
  }
  return policy;
}

export class ComposioSdkTransport implements ConnectorTransport {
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

  async isActive({ userId, toolkit, authConfigId, remoteId }: Pick<AccountRecord, "userId" | "toolkit" | "authConfigId" | "remoteId">) {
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

  async execute(account: AccountRecord, tool: string, input: Record<string, unknown>, signal: AbortSignal,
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

  async createTrigger(account: AccountRecord, slug: string, config: Record<string, unknown>, stillAuthorized: () => boolean) {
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

export class ComposioProvider implements ScopedToolProvider {
  private readonly transportIdentity: readonly string[] | undefined;

  constructor(private store: Store, readonly transport: ConnectorTransport, readonly policy: ConnectorPolicy,
              readonly publicUrl: URL, readonly webhookSecret?: string, pluginIdentity?: readonly string[]) {
    const identity = [...pluginIdentity ?? []];
    if ("id" in transport && typeof transport.id === "string" && "version" in transport && typeof transport.version === "string") {
      identity.push(transport.id, transport.version);
    }
    this.transportIdentity = identity.length ? identity : undefined;
  }

  get triggerUpsertBinding(): string | null {
    if (!(this.transport instanceof ComposioSdkTransport)) return null;
    return this.executionVersion("composio-trigger-upsert-v1");
  }

  toolkits(): ConnectorToolkit[] {
    return Array.from(this.policy, ([slug, config]) => ({ slug, tools: Object.keys(config.tools), triggers: config.triggers }));
  }

  definitions(scope: ToolScope): BoundTool[] {
    return this.visibleGrants(scope).map(({ definition, id }) => ({
      definition: this.transportIdentity ? { ...definition, version: this.executionVersion(definition.version) } : definition, binding: id,
    }));
  }

  async toolDefinition(account: AccountRecord, slug: string, fixed: Record<string, string>): Promise<ToolDefinition | undefined> {
    const policy = this.policy.get(account.toolkit);
    if (!policy || policy.authConfigId !== account.authConfigId || !Object.hasOwn(policy.tools, slug)) return undefined;
    const tool = await this.transport.loadTool(slug);
    if (tool.toolkit !== account.toolkit || tool.parameters.type !== "object") return undefined;
    const schema = structuredClone(tool.parameters);
    const properties = isObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const [name, value] of Object.entries(fixed)) {
      if (!Object.hasOwn(properties, name) || !isObject(properties[name])) return undefined;
      properties[name] = { ...properties[name], const: value };
      if (!required.includes(name)) required.push(name);
    }
    schema.properties = properties;
    schema.required = required;
    new Ajv({ strict: false }).compile(schema);
    const description = tool.description.trim().slice(0, 5000);
    if (!description) return undefined;
    const version = createHash("sha256").update(JSON.stringify([schema, policy.tools[slug]])).digest("hex").slice(0, 24);
    return { name: slug, description, version, parameters: schema, effect: policy.tools[slug] };
  }

  async execute(tool: BoundTool, input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
    const load = () => this.visibleGrants(context).find((grant) => grant.id === tool.binding && grant.tool === tool.definition.name
      && this.executionVersion(grant.definition.version) === tool.definition.version);
    const grant = load();
    if (!grant) throw new Error("Connection grant unavailable");
    const account = this.store.connections.account(grant.connectionId);
    if (!account || !Object.entries(grant.fixedArguments).every(([name, value]) => input[name] === value)) {
      throw new Error("Connection grant unavailable");
    }
    const data = await this.transport.execute(account, grant.tool, input, context.signal,
      () => !!this.store.toolScope(context.runId) && !!load());
    const text = typeof data === "string" ? data : JSON.stringify(data);
    return { content: (text || "Composio tool completed.").slice(0, 8000).toWellFormed() };
  }

  private executionVersion(schemaVersion: string): string {
    return this.transportIdentity
      ? createHash("sha256").update(JSON.stringify([schemaVersion, ...this.transportIdentity])).digest("hex").slice(0, 24)
      : schemaVersion;
  }

  private visibleGrants(scope: ToolScope): GrantRecord[] {
    if (!this.store.access.canUse(scope, "connections")) return [];
    return this.store.connections.scopedGrants(scope).filter((grant) => {
      const account = this.store.connections.account(grant.connectionId)!;
      const policy = this.policy.get(account.toolkit);
      return policy?.authConfigId === account.authConfigId && policy.tools[grant.tool] === grant.effect
        && (grant.effect === "read" || account.userId === scope.userId);
    });
  }
}
