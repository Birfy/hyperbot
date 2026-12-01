import type { ToolDefinition } from "@hyperbot/contracts";
import type { ScopedToolProvider } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { ToolCallRecord } from "@hyperbot/persistence/tool-store";

export const maxStoredToolResult = 128_000;
const pageSize = 3_000;
const inlineLimit = 8_192;
const name = "read_tool_result";

const definition = {
  name, version: "2", effect: "read",
  description: "Read a retained result from this task. Supply result_id and a literal query to locate a passage anywhere in the result. Search ignores case. Use the returned next_offset to find another match, or omit query to read sequential pages.",
  parameters: { type: "object", additionalProperties: false, required: ["result_id"], properties: {
    result_id: { type: "string", pattern: "^[a-f0-9-]{36}$" },
    query: { type: "string", minLength: 1, maxLength: 160 },
    offset: { type: "integer", minimum: 0, maximum: maxStoredToolResult },
  } },
} satisfies ToolDefinition;

function endAt(text: string, offset: number) {
  const next = text.charCodeAt(offset);
  return next >= 0xdc00 && next <= 0xdfff ? offset - 1 : offset;
}

function page(text: string, offset: number, size = pageSize) {
  let end = endAt(text, Math.min(text.length, offset + size));
  let value = text.slice(offset, end).toWellFormed();
  if (JSON.stringify(value).length > 7_500) {
    end = endAt(text, Math.min(text.length, offset + 1_200));
    value = text.slice(offset, end).toWellFormed();
  }
  return { text: value, next_offset: end < text.length ? end : null };
}

export function toolReply(call: ToolCallRecord, canPage: boolean) {
  const content = call.content ?? "The tool did not complete.";
  if (content.length <= inlineLimit) return content;
  if (canPage && call.status === "complete") {
    return JSON.stringify({ status: "partial", result_id: call.id, ...page(content, 0, call.name === "fetch_webpage" ? 7000 : pageSize) });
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
    const offset = Number(parameters.offset ?? 0);
    if (!result || result.length <= inlineLimit || !Number.isSafeInteger(offset) || offset < 0 || offset > result.length) {
      return { content: JSON.stringify({ error: "tool_result_unavailable", message: "Use a result ID and offset reported by a tool in this task." }) };
    }
    const query = parameters.query;
    if (typeof query === "string" && query.length > 0 && query.length <= 160) {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      pattern.lastIndex = offset;
      const match = pattern.exec(result);
      if (!match) return { content: JSON.stringify({ result_id: id, status: "no_match", next_offset: null }) };
      const next = match.index + match[0].length;
      const start = endAt(result, Math.max(0, match.index - 400));
      const end = endAt(result, Math.min(result.length, next + 1200));
      return { content: JSON.stringify({ result_id: id, match_offset: match.index, text: result.slice(start, end),
        next_offset: next < result.length ? next : null }) };
    }
    return { content: JSON.stringify({ result_id: id, ...page(result, offset) }) };
  }
}
