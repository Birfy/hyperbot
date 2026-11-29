import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import type { ConnectorToolkit, ToolDefinition } from "@hyperbot/contracts";
import { platformServices, type BoundTool, type ConnectorTransport, type ScopedToolProvider, type ToolContext, type ToolResult, type ToolScope } from "@hyperbot/core";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { persistenceServices } from "@hyperbot/persistence";
import type { AccountRecord, GrantRecord } from "@hyperbot/persistence/connections";
import type { RuntimeStore } from "@hyperbot/persistence";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

interface ToolkitPolicy {
  authConfigId: string;
  tools: Record<string, "read" | "write">;
  triggers: string[];
}
export type ConnectorPolicy = ReadonlyMap<string, ToolkitPolicy>;
export type { VerifiedTriggerEvent } from "@hyperbot/core";

export type ConnectorGateway = Pick<ComposioProvider, keyof ComposioProvider>;
export const connectorServices = Object.freeze({ gateway: pluginService<ConnectorGateway | null>("connector-gateway") });

export function composioGatewayPlugin({ policy, publicUrl, webhookSecret, configured, external }: {
  policy?: string; publicUrl?: string; webhookSecret?: string; configured: boolean; external: ReadonlySet<string>;
}): HyperbotPlugin {
  const { gateway } = connectorServices;
  const { store } = persistenceServices;
  const { connectorTransport } = platformServices;
  return { id: gateway.id, version: "1", provides: [gateway], requires: [store], optional: [connectorTransport], activate(host) {
    const transport = host.get(connectorTransport);
    if (!transport && !policy && !configured) return host.provide(gateway, null);
    if (!policy || !publicUrl || !transport) {
      throw new Error("Configure the toolkit policy, Hyperbot public URL and either a connector transport or the Composio API key");
    }
    const url = new URL(publicUrl);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) || url.username || url.password) {
      throw new Error("Hyperbot public URL for Composio must use HTTPS outside loopback");
    }
    const owner = host.provider(connectorTransport);
    const revision = owner && external.has(owner.id) ? [owner.id, owner.version] : undefined;
    host.provide(gateway, new ComposioProvider(host.require(store), transport, readConnectorPolicy(policy), url, webhookSecret, revision));
  } };
}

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

export class ComposioProvider implements ScopedToolProvider {
  private readonly transportIdentity: readonly string[] | undefined;

  constructor(private store: RuntimeStore, readonly transport: ConnectorTransport, readonly policy: ConnectorPolicy,
              readonly publicUrl: URL, readonly webhookSecret?: string, pluginIdentity?: readonly string[]) {
    const identity = [...pluginIdentity ?? []];
    if ("id" in transport && typeof transport.id === "string" && "version" in transport && typeof transport.version === "string") {
      identity.push(transport.id, transport.version);
    }
    this.transportIdentity = identity.length ? identity : undefined;
  }

  get triggerUpsertBinding(): string | null {
    const binding = this.transport.triggerUpsertBinding;
    return binding ? this.executionVersion(binding) : null;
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
