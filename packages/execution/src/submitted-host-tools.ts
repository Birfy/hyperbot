import type { HostToolSpec, ToolDefinition } from "@hyperbot/contracts";
import { toolSchemaDigest, type BoundTool, type ScopedToolProvider, type ToolScope } from "@hyperbot/core";

function definition({ name, description, parameters, discover }: HostToolSpec): ToolDefinition {
  // The runtime records an invocation. The host owns the tool's effects and permissions.
  // An omitted discover flag has always offered the schema on the first turn.
  return { name, description, parameters, version: "1", effect: "read", ...(!discover && { discovery: "eager" as const }) };
}

function bound(tool: HostToolSpec): BoundTool {
  return { binding: tool.name, definition: definition(tool) };
}

export function submittedHostTools(read: (runId: string) => readonly HostToolSpec[] | undefined): ScopedToolProvider {
  const toolsFor = (scope: ToolScope) => scope.hostExecution?.toolCatalog ? read(scope.runId) ?? [] : [];
  return {
    definitions: (scope) => toolsFor(scope).filter((tool) => !tool.discover).map(bound),
    catalog: {
      list(scope) {
        return toolsFor(scope).filter((tool) => tool.discover).map((tool) => {
          const { parameters, ...entry } = definition(tool);
          return { entry: { ...entry, schemaDigest: toolSchemaDigest(parameters) }, binding: tool.name };
        });
      },
      resolve(scope, _reference, name) {
        const tool = toolsFor(scope).find((candidate) => candidate.discover && candidate.name === name);
        return tool && bound(tool);
      },
    },
    async execute(_tool, _parameters, { callId, signal }) {
      signal.throwIfAborted();
      return { content: "", wait: { kind: "invocation", reference: callId } };
    },
  };
}
