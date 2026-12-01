import assert from "node:assert/strict";
import test from "node:test";
import { ToolResultPages, toolReply } from "../packages/execution/dist/tool-results.js";

test("locates literal matches in retained results with task-scoped access", async () => {
  const id = "13e59b75-653a-458f-95bb-434a82767977";
  const prefix = "A".repeat(90_000);
  const text = prefix + "Item[7] first passage. " + "B".repeat(5000) + "ITEM[7] second passage.";
  const call = { id, status: "complete", content: text };
  const partial = JSON.parse(toolReply(call, true));
  assert.equal(partial.result_id, id);
  const tool = new ToolResultPages({ tools: {
    completedResult(runId, resultId) { return runId === "owner" && resultId === id ? text : null; },
  } });
  const read = async (parameters, runId = "owner") => JSON.parse((await tool.execute(null,
    { result_id: id, ...parameters }, { runId, signal: new AbortController().signal })).content);
  const first = await read({ query: "item[7]" });
  assert.equal(first.match_offset, prefix.length);
  assert.match(first.text, /first passage/);
  assert.ok(first.text.length < 3000);
  const second = await read({ query: "item[7]", offset: first.next_offset });
  assert.match(second.text, /second passage/);
  assert.deepEqual((await read({ query: "item.7" })).status, "no_match");
  assert.equal((await read({ query: "item[7]" }, "another-run")).error, "tool_result_unavailable");
  assert.equal((await read({ offset: partial.next_offset })).text, "A".repeat(3000));
});
