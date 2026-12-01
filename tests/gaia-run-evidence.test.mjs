import assert from "node:assert/strict";
import test from "node:test";
import { awaitOfficialRun, evidenceOutcomes } from "./support/gaia-run-evidence.mjs";

test("the case clock aborts a pending SDK poll and reports the run deadline", async () => {
  const abort = new AbortController();
  const client = {
    getRun(_id, signal) {
      assert.equal(signal, abort.signal);
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        abort.abort();
      });
    },
  };
  await assert.rejects(awaitOfficialRun(client, "run", abort.signal), /run_deadline/);
  await assert.rejects(awaitOfficialRun({ getRun: async () => ({ state: "waiting_user" }) }, "run"), /waiting_user/);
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
    toolFailures: { failed: 0, denied: 0, unknown: 1 },
    delivery: "unverified",
  });
});
