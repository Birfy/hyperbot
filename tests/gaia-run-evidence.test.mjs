import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { awaitOfficialRun, evidenceOutcomes, lockOfficialAttempt, officialAttemptDirectory, pendingOfficialCases } from "./support/gaia-run-evidence.mjs";

test("GAIA first-pass receipts survive a restart and retries have a separate destination", async t => {
  const root = await mkdtemp(join(tmpdir(), "gaia-attempt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = officialAttemptDirectory(root);
  const retry = officialAttemptDirectory(root, "2");
  assert.equal(first, root);
  assert.equal(retry, join(root, "attempts", "2"));
  assert.throws(() => officialAttemptDirectory(root, "../other"), /positive integer/);

  const cases = [{ id: "existing" }, { id: "unstarted" }];
  const unlockFirst = await lockOfficialAttempt(first);
  await assert.rejects(lockOfficialAttempt(first), /already running/);
  await writeFile(join(first, "outcomes", "existing.json"), "{}");
  await assert.rejects(pendingOfficialCases(cases, first, false), /already has case receipts/);
  assert.deepEqual(await pendingOfficialCases(cases, first, true), [cases[1]]);
  await unlockFirst();
  await (await lockOfficialAttempt(first))();
  await (await lockOfficialAttempt(retry))();
  assert.deepEqual(await pendingOfficialCases(cases, retry, false), cases);
});

test("the case clock aborts a pending SDK poll and reports the run deadline", async () => {
  const abort = new AbortController();
  const client = {
    getRun(_id, signal) {
      assert.equal(signal, abort.signal);
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        abort.abort(new DOMException("Deadline reached", "TimeoutError"));
      });
    },
  };
  await assert.rejects(awaitOfficialRun(client, "run", abort.signal), /run_deadline/);
  await assert.rejects(awaitOfficialRun(client, "run", AbortSignal.abort()), /run_cancelled/);
  await assert.rejects(awaitOfficialRun({ getRun: async (_id, signal) => {
    assert.equal(signal, undefined);
    return { state: "waiting_user" };
  } }, "run"), /waiting_user/);
});

test("the desktop evaluator waits for capacity and approves staging only the authorized task artifact", async () => {
  const states = ["waiting_computer", "waiting_user", "succeeded"];
  const action = { id: "action", runId: "run", kind: "approval", status: "pending", toolName: "computer_stage_artifact",
    inputArtifact: { id: "attachment" }, parameters: { artifact_id: "attachment" } };
  const approvals = [];
  const client = {
    getRun: async () => ({ state: states.shift() }),
    listActions: async () => [action],
    resolveAction: async (...args) => approvals.push(args),
  };
  assert.equal((await awaitOfficialRun(client, "run", undefined, { computer: true })).state, "succeeded");
  assert.deepEqual(approvals, [["action", { decision: "approve" }]]);
  for (const change of [{ runId: "other" }, { inputArtifact: undefined }, { toolName: "computer_export_file" }]) {
    const other = { ...client, getRun: async () => ({ state: "waiting_user" }), listActions: async () => [{ ...action, ...change }] };
    await assert.rejects(awaitOfficialRun(other, "run", undefined, { computer: true }), /waiting_user/);
  }
  assert.equal(approvals.length, 1);
});

test("evidence distinguishes repeated research, provider failures and Chat delivery without storing tool content", () => {
  const reply = (name, data) => ({ name, status: "complete", content: JSON.stringify(data) });
  const result = evidenceOutcomes({ state: "succeeded", browserVerified: false }, [
    reply("web_search", { status: "ok", research: { newSources: 2 }, source: "private" }),
    reply("fetch_webpage", { status: "ok", reused: true }),
    reply("web_search", { status: "empty" }),
    reply("fetch_webpage", { status: "unavailable" }),
    reply("fetch_webpage", { status: "retrieval_budget_exhausted" }),
    { status: "unknown", name: "write_file", content: "private receipt" },
  ]);
  assert.deepEqual(result, {
    research: { new: 2, repeated: 1, empty: 1, unavailable: 1, budgetExhausted: 1 },
    webReads: { fetch_webpage: { ok: 1, unavailable: 1, retrieval_budget_exhausted: 1 } },
    toolFailures: { failed: 0, denied: 0, unknown: 1 },
    delivery: "unverified",
  });
});

test("web read outcomes classify provider responses without treating transport success as evidence", () => {
  const reads = [
    { name: "web_fetch", content: "Fetched https://example.org/a (HTTP 200)\n\nVerifying your browser" },
    { name: "web_fetch", content: "Fetched https://example.org/a (HTTP 403)\n\nAccess denied" },
    { name: "web_fetch", content: '{"status":"unavailable"}' },
    { name: "computer_fetch_url", content: '{"status":"passage_not_found"}' },
    { name: "computer_fetch_url", content: '{"status":"sensitive page text"}' },
    { name: "computer_fetch_url", status: "failed" },
  ].map(r => ({ status: "complete", ...r }));
  const { webReads } = evidenceOutcomes({ state: "failed" }, reads);
  assert.deepEqual(webReads, {
    web_fetch: { http_2xx: 1, http_non_2xx: 1, unavailable: 1 },
    computer_fetch_url: { passage_not_found: 1, unclassified: 1, tool_incomplete: 1 },
  });
});

test("batch retrieval telemetry counts each source and preserves individual failures", () => {
  const pages = [{ status: "ok", reused: true }, { status: "ok" }, { status: "unavailable" }];
  const receipt = { name: "fetch_webpage", status: "complete", content: "Artifact ID: generated\n" + JSON.stringify({ pages }) };
  const result = evidenceOutcomes({ state: "succeeded", browserVerified: true }, [receipt]);
  assert.deepEqual(result.webReads.fetch_webpage, { ok: 2, unavailable: 1 });
  assert.deepEqual(result.research, { new: 1, repeated: 1, empty: 0, unavailable: 1, budgetExhausted: 0 });
});

test("official evaluation resolves granted file approvals for the same run and records the receipt", async () => {
  for (const tool of ["sandbox_python_file", "computer_export_file"]) {
    const approvals = [];
    let approved = false;
    const client = {
      getRun: async () => ({ state: approved ? "succeeded" : "waiting_user" }),
      listActions: async () => [{ id: "action", runId: "run", kind: "approval", status: "pending", toolName: tool }],
      resolveAction: async () => { approved = true; },
    };
    assert.equal((await awaitOfficialRun(client, "run", undefined, { computer: true, fileGrants: [tool],
      onApproval: a => approvals.push(a) })).state, "succeeded");
    assert.deepEqual(approvals, [{ id: "action", tool }]);
  }
});
