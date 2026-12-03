import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Store } from "../../../packages/persistence/dist/index.js";
import { rgbPng } from "../../../tests/support/png.mjs";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { usageProfile } from "../../../tests/support/usage.mjs";
import { approvalCard, browserHarness, eventually, send } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct, postFiles } from "./advanced-product-native-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

test("HX-25 a paused vision task keeps its image model across a profile edit and Worker restart", { timeout: 50_000 }, async (t) => {
  const vision = "inspection-vision";
  const textual = "inspection-text";
  const calls = [];
  const original = "Check the selected breaker against the maintenance register, then ask for the output format.";
  const independent = "List three handoff checks for the maintenance shift.";
  const noVision = "Explain whether the textual model can inspect these image pixels.";
  const diagram = rgbPng(2, 1, Buffer.from([190, 30, 45, 50, 180, 90]));
  const setup = await nativeProduct(t, (body) => {
    const { call, context, results } = modelTurn(body);
    const input = context.current_request;
    const pixels = body.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
      .flatMap(({ image_url }) => image_url?.url ? [image_url.url] : []);
    calls.push({ input, model: body.model, pixels: pixels.length, history: context.prior_turns ?? [] });
    if (input === independent) {
      assert.equal(body.model, textual);
      assert.deepEqual(context.prior_turns ?? [], []);
      assert.deepEqual(pixels, []);
      return answer("Check the owner, due time, and handoff receipt.");
    }
    const files = Object.fromEntries(context.input_artifacts.map(({ id, name }) => [name, id]));
    if (!results.length) return call("diagram", "read_artifact", { artifact_id: files["breakers.png"] });
    if (input === noVision) {
      assert.equal(body.model, textual);
      assert.deepEqual(pixels, []);
      assert.match(results[0].content, /image|vision/i);
      return answer("This model cannot verify the breaker visually.");
    }
    assert.equal(body.model, vision);
    if (results.length === 1) assert(pixels.some((url) => url.startsWith("data:image/")),
      "Missing input image after " + results[0].content);
    if (results.length === 1) return call("register", "read_artifact", { artifact_id: files["register.txt"] });
    const register = JSON.parse(results[1].content).text;
    assert.match(register, /Red: CB-7.*Green: CB-17/s);
    if (results.length === 2) return call("format", "ask_user", { question: "Choose an output format.", options: ["Markdown", "Plain text"] });
    assert.match(results[2].content, /Markdown/);
    if (results.length === 3) return call("report", "save_text_artifact",
      { name: "inspection.md", text: "# CB-7\nThe red breaker matches the maintenance register.", format: "markdown" });
    return answer("CB-7 was confirmed and the report is ready.");
  }, { models: [vision, textual], workerEnv: { HYPERBOT_MODEL: vision } });
  const bot = await setup.client.createBot("Electrical reviewer", "Read the diagram and report the checked identifier.",
    { enabledTools: ["ask_user", "save_text_artifact"] });
  const input = [{ name: "breakers.png", bytes: diagram }, { name: "register.txt", bytes: "Red: CB-7\nGreen: CB-17" }];
  const task = await postFiles(setup.client, bot, original, input);
  const choice = await pendingAction(setup.client, task.run.id);
  const selected = await setup.client.updateBot(bot.id, { modelId: textual, expectedVersion: bot.profileVersion });
  assert.equal(selected.modelId, textual);
  const next = await setup.boot({ replaceWorker: true });
  const newTask = await postFiles(next.client, bot, independent, []);
  assert.equal((await finish(next.client, newTask.run.id)).output, "Check the owner, due time, and handoff receipt.");
  assert.equal((await next.client.listActions(task.run.id))[0].id, choice.id);
  const open = await browserHarness(t, next.address, setup.token);
  const { page } = await open("HX-25", `/#bot/${bot.id}/${task.conversation.id}`);
  const card = page.getByRole("region", { name: "Your answer is needed" });
  await card.getByRole("button", { name: "Markdown", exact: true }).click();
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(next.client, task.run.id)).output, "CB-7 was confirmed and the report is ready.");
  const [artifact] = await next.client.listArtifacts(task.run.id);
  assert.match(await (await next.client.downloadArtifact(artifact.id)).text(), /^# CB-7\n/);
  const textTask = await postFiles(next.client, bot, noVision, input);
  assert.equal((await finish(next.client, textTask.run.id)).output, "This model cannot verify the breaker visually.");
  const events = await Array.fromAsync(next.client.events(task.run.id));
  assert.equal(events.filter(({ type, actionId }) => type === "action.resolved" && actionId === choice.id).length, 1);
  assert(calls.some(({ input, model, pixels }) => input === original && model === vision && pixels > 0));
  assert(calls.filter(({ input }) => input === independent || input === noVision).every(({ model, pixels }) => model === textual && !pixels));
});

test("HX-27 two Chat tasks contend for one unknown-usage call and background extraction is denied separately", { timeout: 55_000 }, async (t) => {
  const bots = [];
  const calls = [];
  const holds = new Map();
  const setup = await nativeProduct(t, async (body) => {
    const { context } = modelTurn(body);
    const input = context?.current_request;
    assert(input?.includes("handover"), "Unexpected background model call");
    calls.push(input);
    await holds.get(input)?.promise;
    return answer("Verified sources retained in the handover.");
  }, {
    async configure({ directory, database }) {
      const store = new Store(database);
      try {
        for (const name of ["Budget A", "Budget B", "Independent budget"]) {
          const bot = store.createBot(name, "Prepare a handover.");
          store.setMemoryCapture(bot.id, true);
          bots.push(bot);
        }
      } finally { store.close(); }
      return { HYPERBOT_PROFILE: await usageProfile(directory, {
        bots: Object.fromEntries(bots.map(({ id }) => [id, [{ period: "day", calls: 1 }, { period: "day", calls: 0, automatedOnly: true }]])),
      }), HYPERBOT_MAX_ACTIVE_RUNS: "4" };
    },
  });
  const { client } = setup;
  const open = await browserHarness(t, setup.address, setup.token);
  for (const [index, bot] of bots.slice(0, 2).entries()) {
    const tabs = [];
    for (const project of ["A", "B"]) {
      const thread = await client.createConversation(bot.id);
      const { page } = await open(`HX-27-${index}-${project}`, `/#bot/${bot.id}/${thread.id}`);
      tabs.push({ page, thread, input: `Prepare handover for ${index}-${project}. I always prefer one-line handover summaries.` });
    }
    const [first, second] = index === 0 ? tabs : tabs.reverse();
    const hold = Promise.withResolvers();
    holds.set(first.input, hold);
    try {
      await send(first.page, first.input);
      await eventually(() => calls.includes(first.input));
      await send(second.page, second.input);
      const blocked = await eventually(async () => (await client.listRuns(second.thread.id))[0]);
      const rejected = await finish(client, blocked.id);
      assert.equal(rejected.error, "model_budget_exceeded");
      assert(!calls.includes(second.input));
      await second.page.getByText(/model.*budget|model.*limit/i).first().waitFor();
    } finally { hold.resolve(); }
    const [run] = await client.listRuns(first.thread.id);
    assert.equal((await finish(client, run.id)).output, "Verified sources retained in the handover.");
    const receipt = await eventually(async () => {
      const report = await client.runUsage(run.id);
      return report.buckets.find(({ key }) => key === "memory_capture")?.deniedCalls && report;
    });
    assert.equal(receipt.totals.calls, 1);
    assert.equal(receipt.totals.measuredCalls, 0);
    assert.equal(receipt.buckets.find(({ key }) => key === "memory_capture").deniedCalls, 1);
    assert.equal((await client.usage({ botId: bot.id })).totals.deniedCalls, 2);
  }
  const isolated = await client.createRun(bots[2].id, "Prepare a distinct handover.", randomUUID());
  assert.equal((await finish(client, isolated.id)).state, "succeeded");
  assert.deepEqual(calls, [
    "Prepare handover for 0-A. I always prefer one-line handover summaries.",
    "Prepare handover for 1-B. I always prefer one-line handover summaries.",
    "Prepare a distinct handover.",
  ]);
});

test("HX-19 forty turns keep both policy revisions while one-off US spelling survives only the resumed brief", { timeout: 65_000 }, async (t) => {
  const policies = ["P3 published detail by region.", "P4 supersedes P3 and aggregates by division."];
  const preference = "Use British spelling in all recurring Board reports.";
  const denied = "Always report figures in dinars.";
  const weekly = "Produce this week's report. Use U.S. spelling for this edition only and ask for approval.";
  const requests = [];
  const setup = await nativeProduct(t, (body) => {
    const { call, results, contextTurns } = modelTurn(body);
    const input = contextTurns.findLast(({ current_request }) => [weekly, "Produce next week's report."].includes(current_request));
    const text = JSON.stringify(body.messages);
    if (input?.current_request === weekly) {
      assert(text.includes(policies[0]) && text.includes(policies[1]), "Both policy sources must reach the native model");
      assert(text.includes(preference) && !text.includes(denied), "Only the approved spelling preference should reach this run");
      requests.push(results.length);
      const frozen = input.current_request.includes("this edition only");
      assert(frozen);
      if (!results.length) return call("weekly", "save_text_artifact",
        { name: "board-report.md", text: "# Board Report\nOrganization by division (P4).\nHistorical note: P3 used regions.", format: "markdown" });
      return answer("Organization by division; P3 is retained in the historical note.");
    }
    if (input) {
      assert(text.includes(preference));
      assert(!text.includes(weekly));
      return answer("Organisation by division for next week.");
    }
    if (text.includes("Please remember this British preference")) {
      if (!results.length) return call("spelling", "propose_bot_memory", { text: preference });
      return answer("Preference approved.");
    }
    if (text.includes("Please propose the dinar preference")) {
      if (!results.length) return call("currency", "propose_bot_memory", { text: denied });
      assert.match(results.at(-1).content, /declined|denied/i);
      return answer("Currency preference was declined.");
    }
    return answer("Board discussion recorded.");
  }, {
    async configure({ directory }) {
      const file = join(directory, "summary.mjs");
      const core = new URL("../../../packages/core/dist/index.js", import.meta.url).href;
      await writeFile(file, `import { RollingSummary, agentServices } from ${JSON.stringify(core)};
export default { apiVersion: 1, id: "board-history-fixture", version: "1", plugins: [{
  id: "agent-context", version: "1", provides: [agentServices.context],
  activate(host) {
    host.provide(agentServices.context, new RollingSummary(({ previous, sources }) => {
      const history = [previous?.text, ...sources.map(({ value }) => value.input)].filter(Boolean).join(" ");
      const known = ${JSON.stringify(policies)}.filter((fact) => history.includes(fact));
      return known.join(" ") || "Board discussion continued.";
    }, "board-policy-summary", "1", 850));
  }
}] };`);
      return { HYPERBOT_PROFILE: await writeProfile(directory, [file]) };
    },
  });
  const { client } = setup;
  const bot = await client.createBot("Board administrator", "Follow recorded policy and authorized spelling preferences.",
    { enabledTools: ["save_text_artifact", "propose_bot_memory"] });
  for (const [input, accepted] of [["Please remember this British preference", true], ["Please propose the dinar preference", false]]) {
    const preferences = await client.createConversation(bot.id);
    const request = await client.sendMessage(preferences.id, input, randomUUID());
    const action = await pendingAction(client, request.id);
    await client.resolveAction(action.id, { decision: accepted ? "approve" : "deny" });
    assert.equal((await finish(client, request.id)).state, "succeeded");
  }
  assert.deepEqual((await client.listMemories(bot.id)).map(({ text }) => text), [preference]);

  const board = await client.createConversation(bot.id);
  const completed = [];
  for (let index = 0; index < 40; index++) {
    const input = index === 0 ? policies[0] : index === 9 ? policies[1] : `Board progress note ${index}: review the finance status, departmental releases and briefing readiness.`;
    const run = await client.sendMessage(board.id, input, randomUUID());
    assert.equal((await finish(client, run.id)).state, "succeeded");
    completed.push(run.id);
  }
  const task = await client.sendMessage(board.id, weekly, randomUUID());
  const approval = await pendingAction(client, task.id);
  const context = await client.runContext(task.id);
  assert.equal(context.strategy.id, "board-policy-summary");
  assert(context.fragments.some((fragment) => fragment.kind === "summary" && fragment.sourceIds.includes(completed[0]) &&
    fragment.sourceIds.includes(completed[9])));
  assert.deepEqual(context.modelHistory.historySummaries, [policies.join(" ")]);
  const restarted = await setup.boot({ replaceWorker: true });
  assert.equal((await restarted.client.listActions(task.id))[0].id, approval.id);
  const open = await browserHarness(t, restarted.address, setup.token);
  const { page } = await open("HX-19", `/#bot/${bot.id}/${board.id}`);
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(restarted.client, task.id)).output, "Organization by division; P3 is retained in the historical note.");
  const [delivered] = await restarted.client.listArtifacts(task.id);
  assert.match(await (await restarted.client.downloadArtifact(delivered.id)).text(), /Organization by division \(P4\).*P3 used regions/s);
  assert.deepEqual(await restarted.client.runContext(task.id), context);
  const next = await postFiles(restarted.client, bot, "Produce next week's report.", []);
  assert.equal((await finish(restarted.client, next.run.id)).output, "Organisation by division for next week.");
  assert.deepEqual((await restarted.client.listMemories(bot.id)).map(({ text }) => text), [preference]);
  assert.deepEqual(requests, [0, 1]);
});

test("HX-28 stop and steering races leave old receipts behind and a new attempt produces only the European handover", { timeout: 55_000 }, async (t) => {
  const waiting = new Map();
  const late = new Set();
  const staleText = "Add the old APAC region.";
  const setup = await nativeProduct(t, async (body) => {
    const { call, results, context } = modelTurn(body);
    const input = context.current_request;
    const source = context.input_artifacts.find(({ name }) => name === "regions.txt");
    if (!results.length) return call("regions", "read_artifact", { artifact_id: source.id });
    if (input.startsWith("Original attempt")) {
      const hold = waiting.get(input);
      hold.started.resolve();
      await hold.release.promise;
      late.add(input);
      return answer("LATE-OLD-PREVIEW · APAC.");
    }
    assert(input.startsWith("Try again") && input.includes("Europe only"));
    const data = JSON.parse(results[0].content).text;
    assert(!JSON.stringify(body.messages).includes(staleText));
    const eu = /^EU=(\d+)$/m.exec(data)[1];
    if (results.length === 1) return call("eu-only", "save_text_artifact",
      { name: "europe-handover.md", format: "markdown", text: `# Europe\nVerified open projects: ${eu}.` });
    return answer("Europe-only handover saved.");
  });
  const { client } = setup;
  const bot = await client.createBot("Handover reviewer", "Read the authorized source material and use the latest scope.",
    { enabledTools: ["save_text_artifact"] });
  const open = await browserHarness(t, setup.address, setup.token);
  for (const [index, steerFirst] of [false, true].entries()) {
    const conversation = await client.createConversation(bot.id);
    const material = await client.uploadArtifact("regions.txt", new Blob(["APAC=987\nEU=12"]), randomUUID());
    const input = `Original attempt ${index}: review the source before planning the handover.`;
    const hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    waiting.set(input, hold);
    const [a, b] = await Promise.all(["a", "b"].map((view) => open(`HX-28-${index}-${view}`, `/#bot/${bot.id}/${conversation.id}`)));
    const task = await client.postMessage(conversation.id, { input, artifactIds: [material.id] }, randomUUID());
    const [old] = task.runs;
    const taskCard = a.page.locator(`[data-run-id="${old.id}"]`);
    let started = false;
    hold.started.promise.then(() => { started = true; });
    const oldReceipt = () => b.page.evaluate(async ({ id, text, key }) => {
      const reply = await fetch(`/api/runs/${id}/steering`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ text, key, expectedAttempt: 0 }) });
      return { status: reply.status, data: await reply.json() };
    }, { id: old.id, text: staleText, key: randomUUID() });
    let race;
    try {
      await eventually(() => started);
      if (steerFirst) race = await oldReceipt();
      await taskCard.getByRole("button", { name: "Stop task", exact: true }).click();
      assert.equal((await finish(client, old.id)).state, "cancelled");
      if (!steerFirst) race = await oldReceipt();
      assert.equal(steerFirst ? race.data.runId : race.status, steerFirst ? old.id : 409);
    } finally { hold.release.resolve(); }
    await eventually(() => late.has(input));
    const abandoned = await client.getRun(old.id);
    assert.deepEqual([abandoned.state, abandoned.output], ["cancelled", null]);
    assert.deepEqual(await client.listArtifacts(old.id), []);
    const receipts = await client.runSteering(old.id);
    assert.equal(receipts.length, steerFirst ? 1 : 0);
    if (steerFirst) assert.deepEqual([receipts[0].runId, receipts[0].attempt], [old.id, 0]);

    const current = (await client.postMessage(conversation.id, { input: "Try again with Europe only.", artifactIds: [material.id] }, randomUUID())).runs[0];
    assert.notEqual(current.id, old.id);
    await pendingAction(client, current.id);
    await approvalCard(a.page.locator(`[data-run-id="${current.id}"]`)).getByRole("button", { name: "Allow once" }).click();
    assert.equal((await finish(client, current.id)).output, "Europe-only handover saved.");
    const [report] = await client.listArtifacts(current.id);
    assert.equal(await (await client.downloadArtifact(report.id)).text(), "# Europe\nVerified open projects: 12.");
    assert.deepEqual(await client.runSteering(current.id), []);
    assert.equal(await a.page.getByText(/LATE-OLD-PREVIEW/).count(), 0);
  }
});

test("HX-26 two Agent Core window changes and a Worker restart preserve the approved early contract exception", { timeout: 55_000 }, async (t) => {
  let database, approvedId;
  let phase = "rule";
  let beforeReads = 0, afterReads = 0;
  let task;
  const evidence = "R-12 page 1: Signed E7 emergency contracts may exceed GBP 800 up to GBP 1200.";
  const contractRows = "Record 41=1000 proof=E7; record 42=1000 proof=missing.";
  const setup = await nativeProduct(t, (body) => {
    if (!body.tools?.length) return answer("Reviewing the contract evidence.");
    const { call, results } = modelTurn(body);
    const byId = new Map(results.map(({ tool_call_id, content }) => [tool_call_id, content]));
    if (phase === "rule") {
      phase = "preserve";
      return call("source-rule", "read_file", { page: 1 });
    }
    if (phase === "preserve") {
      assert.equal(byId.get("source-rule"), evidence);
      phase = "first window";
      return call("retain-rule", "save_text_artifact",
        { name: "approved-exception.txt", format: "text", text: byId.get("source-rule") });
    }
    if (phase === "first window") {
      if (!approvedId) {
        approvedId = /Artifact ID: ([a-f0-9-]{36})/.exec(byId.get("retain-rule"))?.[1];
        assert(approvedId);
      }
      if (!receipts().events.length) {
        assert(beforeReads < 3, "The first appendix exhausted the test without switching windows");
        return call(`appendix-${beforeReads}`, "read_file", { page: 2 + beforeReads++ });
      }
      phase = "second window";
      return call("continue", "ask_user", { question: "Continue the review using the approved exception?", options: ["Continue", "Stop"] });
    }
    if (phase === "second window") {
      if (!afterReads) assert.match(byId.get("continue"), /Continue/);
      if (receipts().events.length < 2) {
        assert(afterReads < 3, "The second appendix exhausted the test without switching windows");
        return call(`supplement-${afterReads}`, "read_file", { page: 5 + afterReads++ });
      }
      phase = "records";
      return call("source-rows", "read_file", { page: 9 });
    }
    if (phase === "records") {
      assert.match(byId.get("source-rows"), /Record 41=1000 proof=E7/);
      phase = "recovered rule";
      return call("read-rule", "read_artifact", { artifact_id: approvedId });
    }
    const rule = JSON.parse(byId.get("read-rule")).text;
    assert.equal(rule, evidence);
    const ceiling = Number(/up to GBP (\d+)/.exec(rule)[1]);
    const rows = [...byId.get("source-rows").matchAll(/(?:Record|record) (\d+)=(\d+) proof=(\w+)/g)];
    assert.equal(rows.length, 2);
    return answer(rows.map(([, id, amount, proof]) => proof === "E7" && Number(amount) <= ceiling
      ? `${id} meets R-12 (manual p. 1; proof E7)` : `${id} missing signed proof`).join("; "));
  }, {
    workerEnv: { HYPERBOT_MODEL: "deepseek-v4-flash" },
    async configure({ directory, database: file }) {
      database = file;
      const extension = join(directory, "windows.mjs");
      const noise = Array.from({ length: 7900 }, (_, index) => String.fromCodePoint(0x5200 + index)).join("");
      const importAgent = new URL("../../../packages/agent-core/dist/index.js", import.meta.url).href;
      const importCore = new URL("../../../packages/core/dist/index.js", import.meta.url).href;
      await writeFile(extension, `import { nativeWindowPlugin } from ${JSON.stringify(importAgent)};
import { toolServices } from ${JSON.stringify(importCore)};
export default { apiVersion: 1, id: "contract-window-fixture", version: "1", plugins: [nativeWindowPlugin(7168), {
  id: "contract-evidence", version: "1", contributes: [toolServices.registered], activate(host) {
    host.contribute(toolServices.registered, {
      definitions: () => [{ name: "read_file", version: "1", description: "Read a test contract page.", effect: "read",
        parameters: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 9 } }, required: ["page"], additionalProperties: false } }],
      async execute(_name, { page }) {
        return { content: (page === 1 ? ${JSON.stringify(evidence)} : page === 9 ? ${JSON.stringify(contractRows)} : "Evidence appendix page " + page + "\\n" + ${JSON.stringify(noise)}) };
      }
    });
  }
}] };\n`);
      return { HYPERBOT_PROFILE: await writeProfile(directory, [extension], [], "minimal") };
    },
  });
  const { client } = setup;
  const bot = await client.createBot("Contract auditor", "Apply the signed exception only when the contract has its supporting proof.",
    { enabledTools: ["read_file", "save_text_artifact", "ask_user"] });
  const packet = await client.uploadArtifact("contract-scope.txt", new Blob(["Audit the authorized contract packet."]), randomUUID());
  task = await client.createRun(bot.id, "Review the contract packet and retain verified evidence across windows.",
    randomUUID(), { artifactIds: [packet.id] });
  const receipts = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return {
        events: db.prepare("SELECT proposal FROM agent_events WHERE run_id = ? AND type = 'window.switched' ORDER BY rowid").all(task.id)
          .map(({ proposal }) => JSON.parse(proposal).payload.window_seq),
        tools: db.prepare("SELECT name FROM tool_calls WHERE run_id = ? ORDER BY rowid").all(task.id).map(({ name }) => name),
      };
    } finally { db.close(); }
  };
  const evidenceApproval = await pendingAction(client, task.id);
  assert.equal(evidenceApproval.toolName, "save_text_artifact");
  await client.resolveAction(evidenceApproval.id, { decision: "approve" });
  const approval = await eventually(async () => {
    const current = await client.getRun(task.id);
    assert(!["failed", "interrupted", "succeeded"].includes(current.state), JSON.stringify({ current, receipts: receipts() }));
    return (await client.listActions(task.id))[0];
  });
  assert.equal(approval.toolName, "ask_user");
  assert.deepEqual(receipts().events, [2]);
  const restarted = await setup.boot({ replaceWorker: true });
  assert.equal((await restarted.client.listActions(task.id))[0].id, approval.id);
  await restarted.client.resolveAction(approval.id, { decision: "answer", text: "Continue" });
  const done = await restarted.client.waitForRun(task.id, undefined, AbortSignal.timeout(22_000));
  assert.equal(done.output, "41 meets R-12 (manual p. 1; proof E7); 42 missing signed proof");
  const final = receipts();
  assert.deepEqual(final.events, [2, 3]);
  assert.deepEqual(final.tools, ["read_file", "save_text_artifact", ...Array(beforeReads).fill("read_file"), "ask_user",
    ...Array(afterReads).fill("read_file"), "read_file", "read_artifact"]);
  const artifact = await restarted.client.listArtifacts(task.id);
  assert.equal(artifact.length, 1);
  assert.equal(await (await restarted.client.downloadArtifact(artifact[0].id)).text(), evidence);
});
