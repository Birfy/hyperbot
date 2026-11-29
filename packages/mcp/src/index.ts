import { createHash } from "node:crypto";
import type { AutomationSource } from "@hyperbot/contracts";
import { agentServices, toolServices, ToolNotDispatched, type BoundTool, type McpCatalogTool, type McpEndpoint,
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

export interface McpServerProfile extends McpEndpoint {
  tools: readonly McpToolProfile[];
}

const serverName = /^[a-z][a-z0-9-]{0,39}$/;
const remoteName = /^[A-Za-z0-9_.-]{1,128}$/;
const localName = /^mcp_[A-Za-z0-9_-]{1,60}$/;
const authorizationValue = /^[ -~]{1,4096}$/;

function allows(grant: McpToolGrant, scope: ToolScope): boolean {
  return grant.botId === scope.botId && grant.userId === scope.userId
    && (grant.applicationId ?? null) === scope.appId && (grant.groupId ?? null) === scope.groupId
    && (grant.automationSource ?? null) === (scope.triggerSource ?? null);
}

function configuredServers(servers: readonly McpServerProfile[]) {
  if (!servers.length || servers.length > 8) throw new Error("Configure between one and eight MCP servers");
  const endpointNames = new Set<string>();
  const toolNames = new Set<string>();
  return servers.map(({ name, url, authorization, tools }) => {
    const endpoint = new URL(url);
    const localHttp = endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if (!serverName.test(name) || endpointNames.has(name) || !tools.length || tools.length > 32
      || (endpoint.protocol !== "https:" && !localHttp) || endpoint.username || endpoint.password || endpoint.hash
      || (authorization !== undefined && !authorizationValue.test(authorization))) {
      throw new Error("Invalid MCP server profile");
    }
    endpointNames.add(name);
    const listed = new Set<string>();
    const entries = tools.map(({ name: remote, exposedName, effect = "write", grants }) => {
      const exposed = exposedName ?? `mcp_${name.replaceAll("-", "_")}_${remote.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      if (!remoteName.test(remote) || listed.has(remote) || !localName.test(exposed) || toolNames.has(exposed)
        || (effect !== "read" && effect !== "write") || !grants.length || grants.some((grant) => !grant.botId || !grant.userId)) {
        throw new Error("MCP tools require unique names and explicit Bot and user grants");
      }
      listed.add(remote);
      toolNames.add(exposed);
      return { remote, exposed, grants: grants.map((grant) => ({ ...grant })), effect };
    });
    const server: McpEndpoint = { name, url: endpoint.href, authorization };
    return { server, entries };
  });
}

type ActiveTool = { server: McpEndpoint; remote: McpCatalogTool; grants: readonly McpToolGrant[]; offer: BoundTool };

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
      if (!discover || !invoke) throw new Error("The selected Agent Core runtime does not support MCP");

      const prepared = await Promise.all(configuredServers(servers).map(async ({ server, entries }): Promise<ActiveTool[]> => {
        const tools = await discover(server, entries.map(({ remote }) => remote), AbortSignal.timeout(14_000))
          .catch((cause: unknown) => { throw new Error(`Could not load MCP catalog for ${server.name}`, { cause }); });
        const catalog = new Map(tools.map((tool) => [tool.name, tool]));
        return entries.map(({ remote, exposed, grants, effect }) => {
          const tool = catalog.get(remote);
          if (!tool || tool.parameters.type !== "object") throw new Error(`MCP catalog is missing a valid tool named ${remote}`);
          const binding = createHash("sha256").update(JSON.stringify([server, exposed, remote, effect, tool.revision])).digest("hex");
          return { server, remote: tool, grants, offer: {
            binding,
            definition: { name: exposed, version: binding.slice(0, 40), description: tool.description, parameters: tool.parameters, effect },
          } };
        });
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
          const result = await invoke(selected.server, selected.remote, parameters, context.signal);
          if (result.status === "changed") throw new ToolNotDispatched("The MCP tool definition changed. Refresh the catalog before trying again.");
          if (result.status === "unavailable") throw new ToolNotDispatched("The MCP server was unavailable before the tool was sent.");
          return { content: result.content };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}
