import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { AutomationSource } from "@hyperbot/contracts";
import { agentServices, toolServices, ToolNotDispatched, ToolReadFailed, type BoundTool, type McpCallReply, type McpConnection,
  type ScopedToolProvider, type ToolScope } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export interface McpToolGrant {
  botId: string;
  userId: string;
  applicationId?: string;
  groupId?: string;
  automationSource?: AutomationSource;
}

export interface McpToolProfile {
  name: string;
  exposedName?: string;
  effect?: "read" | "write";
  grants: readonly McpToolGrant[];
}

export interface McpResourceProfile {
  name: string;
  uri: string;
  exposedName?: string;
  grants: readonly McpToolGrant[];
}

export type McpServerProfile = McpConnection & {
  tools?: readonly McpToolProfile[];
  resources?: readonly McpResourceProfile[];
};

const serverName = /^[a-z][a-z0-9-]{0,39}$/;
const remoteName = /^[A-Za-z0-9_.-]{1,128}$/;
const localName = /^mcp_[A-Za-z0-9_-]{1,60}$/;
const authorizationValue = /^[ -~]{1,4096}$/;
const resourceUri = /^[A-Za-z][A-Za-z0-9+.-]*:[^\x00-\x20\x7f]+$/;
const envKey = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function endpoint(profile: McpServerProfile): McpConnection {
  const { name, transport } = profile;
  if (transport === "stdio") {
    const { command, args, cwd, env } = profile;
    const absolute = (path: string) => typeof path === "string" && path.length <= 2048 && !path.includes("\0") && isAbsolute(path);
    const argument = (value: string) => typeof value === "string" && value.length <= 4096 && !value.includes("\0");
    if (!absolute(command) || (cwd !== undefined && !absolute(cwd))
      || (args !== undefined && (!Array.isArray(args) || args.length > 32 || !args.every(argument)))
      || (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).length > 24
        || Object.entries(env).some(([key, value]) => !envKey.test(key) || !argument(value))))) {
      throw new Error("MCP stdio requires an absolute command path and bounded process arguments");
    }
    return { name, transport, command, args: args && [...args], cwd, env: env && { ...env } };
  }
  const url = new URL(profile.url);
  const localHttp = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((transport !== undefined && transport !== "streamable-http" && transport !== "sse")
    || (url.protocol !== "https:" && !localHttp) || url.username || url.password || url.hash
    || (profile.authorization !== undefined && !authorizationValue.test(profile.authorization))) throw new Error("Invalid MCP HTTP endpoint");
  return { name, url: url.href, authorization: profile.authorization, ...(transport && { transport }) };
}

function allows(grant: McpToolGrant, scope: ToolScope): boolean {
  return grant.botId === scope.botId && grant.userId === scope.userId
    && (grant.applicationId ?? null) === scope.appId && (grant.groupId ?? null) === scope.groupId
    && (grant.automationSource ?? null) === (scope.triggerSource ?? null);
}

function configuredServers(servers: readonly McpServerProfile[]) {
  if (!servers.length || servers.length > 8) throw new Error("Configure between one and eight MCP servers");
  const endpointNames = new Set<string>();
  const toolNames = new Set<string>();
  return servers.map((profile) => {
    const { name, tools = [], resources = [] } = profile;
    if (!serverName.test(name) || endpointNames.has(name) || (!tools.length && !resources.length) || tools.length > 32 || resources.length > 32) {
      throw new Error("Invalid MCP server profile");
    }
    endpointNames.add(name);
    const label = name.replaceAll("-", "_");
    function register(exposed: string, grants: readonly McpToolGrant[]) {
      if (!localName.test(exposed) || toolNames.has(exposed) || !grants.length || grants.some((grant) => !grant.botId || !grant.userId)) {
        throw new Error("MCP capabilities require unique names and explicit Bot and user grants");
      }
      toolNames.add(exposed);
      return grants.map((grant) => ({ ...grant }));
    }
    const listed = new Set<string>();
    const entries = tools.map(({ name: remote, exposedName, effect = "write", grants }) => {
      const exposed = exposedName ?? `mcp_${label}_${remote.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      if (!remoteName.test(remote) || listed.has(remote) || (effect !== "read" && effect !== "write")) throw new Error("Invalid MCP tool profile");
      listed.add(remote);
      return { remote, exposed, grants: register(exposed, grants), effect };
    });
    const uris = new Set<string>();
    const resourceEntries = resources.map(({ name: alias, uri, exposedName, grants }) => {
      const exposed = exposedName ?? `mcp_${label}_resource_${alias.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      if (!remoteName.test(alias) || typeof uri !== "string" || uri.length > 2048 || !resourceUri.test(uri) || uris.has(uri)) {
        throw new Error("Invalid MCP resource profile");
      }
      uris.add(uri);
      return { uri, exposed, grants: register(exposed, grants) };
    });
    return { server: endpoint(profile), entries, resourceEntries };
  });
}

type ActiveTool = {
  grants: readonly McpToolGrant[];
  offer: BoundTool;
  invoke(parameters: Record<string, unknown>, signal: AbortSignal): Promise<McpCallReply>;
};

export function mcpPlugin(servers: readonly McpServerProfile[]): HyperbotPlugin {
  return {
    id: "agent-core-mcp",
    version: "1",
    requires: [agentServices.runtime],
    contributes: [toolServices.scoped],
    async activate(host) {
      const runtime = host.require(agentServices.runtime);
      const discover = runtime.discoverMcp?.bind(runtime);
      const invoke = runtime.invokeMcp?.bind(runtime);
      const discoverResources = runtime.discoverMcpResources?.bind(runtime);
      const readResource = runtime.readMcpResource?.bind(runtime);

      const prepared = await Promise.all(configuredServers(servers).map(async ({ server, entries, resourceEntries }): Promise<ActiveTool[]> => {
        if (entries.length && (!discover || !invoke)) throw new Error("The selected Agent Core runtime does not support MCP tools");
        if (resourceEntries.length && (!discoverResources || !readResource)) throw new Error("The selected Agent Core runtime does not support MCP resources");
        const signal = AbortSignal.timeout(14_000);
        const [tools, resources] = await Promise.all([
          entries.length ? discover!(server, entries.map(({ remote }) => remote), signal) : [],
          resourceEntries.length ? discoverResources!(server, resourceEntries.map(({ uri }) => uri), signal) : [],
        ]).catch((cause: unknown) => { throw new Error(`Could not load MCP catalog for ${server.name}`, { cause }); });
        const toolCatalog = new Map(tools.map((tool) => [tool.name, tool]));
        const resourceCatalog = new Map(resources.map((resource) => [resource.uri, resource]));
        return [
          ...entries.map(({ remote, exposed, grants, effect }): ActiveTool => {
            const tool = toolCatalog.get(remote);
            if (!tool || tool.parameters.type !== "object") throw new Error(`MCP catalog is missing a valid tool named ${remote}`);
            const binding = createHash("sha256").update(JSON.stringify([server, exposed, remote, effect, tool.revision])).digest("hex");
            return { grants, invoke: (parameters, signal) => invoke!(server, tool, parameters, signal), offer: {
              binding,
              definition: { name: exposed, version: binding.slice(0, 40), description: tool.description, parameters: tool.parameters, effect },
            } };
          }),
          ...resourceEntries.map(({ uri, exposed, grants }): ActiveTool => {
            const resource = resourceCatalog.get(uri);
            if (!resource) throw new Error(`MCP catalog is missing the configured resource for ${exposed}`);
            const binding = createHash("sha256").update(JSON.stringify([server, exposed, "resource", uri, resource.revision])).digest("hex");
            return { grants, invoke: (_parameters, signal) => readResource!(server, resource, signal), offer: {
              binding, definition: { name: exposed, version: binding.slice(0, 40), description: resource.description, effect: "read",
                parameters: { type: "object", properties: {}, additionalProperties: false } },
            } };
          }),
        ];
      }));
      const active = new Map(prepared.flat().map((tool) => [tool.offer.definition.name, tool]));
      const provider: ScopedToolProvider = {
        definitions(scope) {
          return [...active.values()].filter((tool) => tool.grants.some((grant) => allows(grant, scope))).map(({ offer }) => offer);
        },
        async execute(tool, parameters, context) {
          const selected = active.get(tool.definition.name);
          if (!selected || tool.binding !== selected.offer.binding || !selected.grants.some((grant) => allows(grant, context))) {
            throw new ToolNotDispatched("The MCP tool is no longer authorized.");
          }
          context.signal.throwIfAborted();
          const result = await selected.invoke(parameters, context.signal);
          if (result.status === "changed") throw new ToolNotDispatched("The MCP tool definition changed. Refresh the catalog before trying again.");
          if (result.status === "unavailable") throw new ToolNotDispatched("The MCP server could not complete this request.");
          if (result.status === "failed") {
            if (tool.definition.effect === "read") throw new ToolReadFailed(result.content, result.errorCode ?? undefined);
            throw new Error("The MCP tool returned an error.");
          }
          return { content: result.content };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}
