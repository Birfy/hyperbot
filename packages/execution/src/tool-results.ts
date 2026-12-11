import type { ToolDefinition } from "@hyperbot/contracts";
import type { ScopedToolProvider } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolCallRecord } from "@hyperbot/persistence/tool-store";

export const maxStoredToolResult = 128_000;
const pageSize = 12_000;
const inlineLimit = 24_576;
const name = "read_tool_result";

const definition = {
  name, version: "1", effect: "read",
  description: "Read the next page of a long result from this task. Use the exact result_id and next_offset returned by the previous tool, and stop when next_offset is null.",
  parameters: { type: "object", additionalProperties: false, required: ["result_id", "offset"], properties: {
    result_id: { type: "string", pattern: "^[a-f0-9-]{36}$" },
    offset: { type: "integer", minimum: 0, maximum: maxStoredToolResult },
  } },
} satisfies ToolDefinition;

function endAt(text: string, offset: number) {
  const next = text.charCodeAt(offset);
  return next >= 0xdc00 && next <= 0xdfff ? offset - 1 : offset;
}

function page(text: string, offset: number) {
  let end = endAt(text, Math.min(text.length, offset + pageSize));
  let value = text.slice(offset, end).toWellFormed();
  if (JSON.stringify(value).length > 24_000) {
    end = endAt(text, Math.min(text.length, offset + 6_000));
    value = text.slice(offset, end).toWellFormed();
  }
  return { text: value, next_offset: end < text.length ? end : null };
}

export function toolReply(call: ToolCallRecord, canPage: boolean) {
  const content = call.content ?? "The tool did not complete.";
  if (content.length <= inlineLimit) return content;
  if (canPage && call.status === "complete") {
    return JSON.stringify({ status: "partial", result_id: call.id, ...page(content, 0) });
  }
  return `${content.slice(0, inlineLimit - 72).toWellFormed()}\n[Output exceeded the inline limit; remaining text is unavailable.]`;
}

export class ToolResultPages implements ScopedToolProvider {
  constructor(private store: RuntimeStore) {}

  definitions() {
    return [{ definition, binding: "task-tool-result-pages" }];
  }

  async execute(_tool: unknown, parameters: Record<string, unknown>, { runId, signal }: { runId: string; signal: AbortSignal }) {
    signal.throwIfAborted();
    const id = String(parameters.result_id);
    const result = this.store.tools.completedResult(runId, id);
    const offset = Number(parameters.offset);
    return { content: JSON.stringify(result && result.length > inlineLimit && offset < result.length
      ? { result_id: id, ...page(result, offset) }
      : { error: "tool_result_unavailable", message: "Use a result ID and offset reported by a tool in this task." }) };
  }
}
