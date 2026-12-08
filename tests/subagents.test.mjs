import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { answer, modelTurn, nativeProduct } from "../apps/chat/test/advanced-product-native-fixture.mjs";

test("private specialists fork completed history, wait on one slot and return one answer", { timeout: 45_000 }, async t => {
  const seen = [];
  const { client } = await nativeProduct(t, body => {
    const { context, call, results } = modelTurn(body);
    const input = context.current_request;
    if (input === "Seed") return answer("Previous fact K87");
    if (input.includes("private research") || input.includes("private review")) {
      const fork = input.includes("private review");
      assert.equal(JSON.stringify(body.messages).includes("K87"), fork);
      assert(!body.tools?.some(({ function: tool }) => ["spawn_agent", "propose_bot_memory", "send_message"].includes(tool.name)));
      seen.push(input);
      return answer(fork ? "Reviewed K87" : "Fact 42");
    }
    switch (results.length) {
      case 0: return call("a", "spawn_agent", { name: "source", task: "Find the number." });
      case 1: return call("b", "fork_agent", { name: "check", role: "review", task: "Check prior fact." });
      case 2: return call("c", "wait_agent", { name: "source" });
      case 3: return call("d", "wait_agent", { name: "check" });
      default:
        assert.match(results[2].content, /Fact 42/);
        assert.match(results[3].content, /Reviewed K87/);
        return answer("Final K87 and 42");
    }
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } });
  const bot = await client.createBot("Owner", "Use specialists.");
  const conversation = await client.createConversation(bot.id);
  const send = async input => {
    const run = await client.sendMessage(conversation.id, input, randomUUID());
    return client.waitForRun(run.id, undefined, t.signal);
  };
  await send("Seed");
  const final = await send("Research and check");
  assert.equal(final.output, "Final K87 and 42", JSON.stringify(final));
  assert.equal(seen.length, 2);
  assert.deepEqual((await client.listSubagents(final.id)).map(task => task.state), ["succeeded", "succeeded"]);
  assert.equal((await client.listRuns(conversation.id)).length, 2);
  const total = (await client.runUsage(final.id)).totals.calls;
  assert(total >= 7, `Root usage should include all five parent and both specialist calls, got ${total}`);
  const events = await Array.fromAsync(client.events(final.id, 0, t.signal));
  assert(events.some(event => event.state === "waiting_child"));
});

test("session search separates private conversations, Bot identities and exact turn reads", { timeout: 45_000 }, async t => {
  let turn;
  const { client } = await nativeProduct(t, body => {
    const { context: { current_request: input }, call, results } = modelTurn(body);
    if (input.startsWith("Seed")) return answer("Record R78 " + input);
    if (!results.length) return call("search", "search_sessions", { query: "R78" });
    if (results.length === 1) {
      assert.match(results[0].content, /Seed authorized/);
      assert.doesNotMatch(results[0].content, /foreign|current/);
      return call("read", "read_session_turn", { id: turn.id });
    }
    assert.match(results[1].content, /Record R78 Seed authorized/);
    return answer("Found R78");
  });
  const primary = await client.createBot("Main", "Search private sessions.");
  const peer = await client.createBot("Other", "Keep records.");
  const conversation = await client.createConversation(primary.id);
  const send = async (id, input) => client.waitForRun((await client.sendMessage(id, input, randomUUID())).id, undefined, t.signal);
  turn = await send((await client.createConversation(primary.id)).id, "Seed authorized");
  await send((await client.createConversation(peer.id)).id, "Seed foreign");
  await send(conversation.id, "Seed current");
  assert.equal((await send(conversation.id, "Find old record")).output, "Found R78");
});

test("cancelling a waiting parent also stops its specialist", { timeout: 30_000 }, async t => {
  const block = Promise.withResolvers();
  const { client } = await nativeProduct(t, async body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research")) {
      await block.promise;
      return answer("Late result");
    }
    return results.length ? call("wait", "wait_agent", { name: "child" })
      : call("start", "spawn_agent", { name: "child", task: "Read a report." });
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } });
  try {
    const bot = await client.createBot("Parent", "Use a specialist.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Research", randomUUID());
    for await (const event of client.events(run.id, 0, t.signal)) if (event.state === "waiting_child") break;
    assert.equal((await client.cancelRun(run.id)).state, "cancelled");
    assert.equal((await client.listSubagents(run.id))[0].state, "cancelled");
  } finally { block.resolve(); }
});

test("a host restart resumes a parked parent once after interrupted child work", { timeout: 40_000 }, async t => {
  const block = Promise.withResolvers();
  const started = Promise.withResolvers();
  let resumed = 0;
  const { client, boot } = await nativeProduct(t, async body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research")) {
      started.resolve();
      await block.promise;
      return answer("Discard stale work");
    }
    if (!results.length) return call("start", "spawn_agent", { name: "proof", task: "Check a reference" });
    if (results.length === 1) return call("wait", "wait_agent", { name: "proof" });
    assert.match(results[1].content, /interrupted|failed|cancelled/);
    resumed++;
    return answer("Partial report");
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "1" } });
  try {
    const bot = await client.createBot("Report", "Delegate research.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Verify references", randomUUID());
    await started.promise;
    assert.equal((await client.getRun(run.id)).state, "waiting_child");
    const { client: restarted } = await boot();
    const final = await restarted.waitForRun(run.id, undefined, AbortSignal.timeout(12_000));
    assert.equal(final.output, "Partial report", JSON.stringify(final));
    assert.equal(resumed, 1);
    assert.equal((await restarted.listSubagents(run.id)).length, 1);
  } finally { block.resolve(); }
});

test("specialist controls list, steer and interrupt within one parent", { timeout: 36_000 }, async t => {
  const block = Promise.withResolvers();
  const { client } = await nativeProduct(t, async body => {
    const { context, call, results } = modelTurn(body);
    if (context.current_request.includes("private research")) {
      await block.promise;
      return answer("Late finding");
    }
    const name = "sources";
    if (!results.length) return call("a", "spawn_agent", { name, task: "Find the source." });
    if (results.length === 1) return call("b", "list_agents", {});
    if (results.length === 2) {
      assert.match(results[1].content, /sources/);
      return call("c", "send_message", { name, message: "Only check public documentation." });
    }
    if (results.length === 3) {
      assert.doesNotMatch(results[2].content, /error|unavailable|denied/);
      return call("d", "interrupt_agent", { name });
    }
    if (results.length === 4) return call("e", "wait_agent", { name });
    assert.match(results[4].content, /cancelled/);
    return answer("Research stopped");
  }, { apiEnv: { HYPERBOT_MAX_ACTIVE_RUNS: "2" } });
  try {
    const bot = await client.createBot("Analyst", "Delegate research.");
    const chat = await client.createConversation(bot.id);
    const run = await client.sendMessage(chat.id, "Research an item", randomUUID());
    const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(20_000));
    assert.equal(final.output, "Research stopped", JSON.stringify(final));
    assert.equal((await client.listSubagents(run.id))[0].state, "cancelled");
  } finally { block.resolve(); }
});
