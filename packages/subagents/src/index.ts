import type { ToolDefinition } from "@hyperbot/contracts";
import { toolServices, type ScopedToolProvider, type SubagentCommand } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

const name = { type: "string", pattern: "^[a-z][a-z0-9_-]{0,47}$" };
const assignment = {
  name, role: { type: "string", enum: ["research", "review"] },
  task: { type: "string", minLength: 1, maxLength: 4000 },
  artifact_ids: { type: "array", items: { type: "string", maxLength: 64 }, maxItems: 8, uniqueItems: true },
};

function tool(name: string, description: string, properties: Record<string, unknown>, required = Object.keys(properties)): ToolDefinition {
  return { name, description, version: "1", effect: "read",
    parameters: { type: "object", properties, required, additionalProperties: false } };
}

const definitions = [
  tool("spawn_agent", "Start a private read-only specialist with a standalone assignment. Up to two can work in parallel. Use wait_agent for the result and synthesize the answer yourself.", assignment, ["name", "task"]),
  tool("fork_agent", "Start a read-only specialist with prior completed conversation turns. Include the current assignment and any required attachment IDs.", assignment, ["name", "task"]),
  tool("list_agents", "List your private specialists and their current states.", {}),
  tool("wait_agent", "Wait for a named specialist to finish and read its result. Avoid polling.", { name }),
  tool("send_message", "Steer a queued or running specialist by name. This is private to the current task.", {
    name, message: { type: "string", minLength: 1, maxLength: 2000 },
  }),
  tool("interrupt_agent", "Stop a named specialist when its work is no longer needed.", { name }),
];

function command(tool: string, args: Record<string, unknown>): SubagentCommand {
  const name = String(args.name);
  switch (tool) {
    case "spawn_agent":
    case "fork_agent":
      return { action: "start", mode: tool === "spawn_agent" ? "spawn" : "fork", name,
        role: args.role === "review" ? "review" : "research", task: String(args.task),
        artifactIds: Array.isArray(args.artifact_ids) ? args.artifact_ids : [] };
    case "list_agents": return { action: "list" };
    case "wait_agent": return { action: "wait", name };
    case "send_message": return { action: "message", name, text: String(args.message) };
    case "interrupt_agent": return { action: "interrupt", name };
    default: throw new Error("Unknown specialist operation");
  }
}

export const subagentsPlugin: HyperbotPlugin = {
  id: "subagents", version: "1", contributes: [toolServices.scoped],
  activate(host) {
    const provider: ScopedToolProvider = {
      definitions(scope) {
        if (!scope.conversationId || scope.groupId || scope.triggerSource || scope.hostExecution) return [];
        return definitions.map(definition => ({ definition, binding: definition.name }));
      },
      async execute({ definition }, args) {
        return { content: "", subagent: command(definition.name, args) };
      },
    };
    host.contribute(toolServices.scoped, provider);
  },
};
