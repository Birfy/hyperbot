import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { writeProfile } from "./support/profiles.mjs";
import { start } from "./support/process.mjs";

for (const finalize of [false, true]) {
  test(finalize ? "native evidence finalization uses a tool-free final call"
    : "the run exposes the native iteration limit without losing completed read receipts",
  { timeout: 35_000 }, (t) => verifyLimit(t, finalize));
}

test("the official GAIA profile can answer after 65 native tool rounds", { timeout: 120_000 },
  (t) => verifyLimit(t, false, true));

test("the turn-budget notice lets a run converge before hitting the iteration limit", { timeout: 35_000 },
  (t) => verifyLimit(t, false, false, true));

async function verifyLimit(t, finalize, gaia = false, converge = false) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-agent-run-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let artifactId;
  let calls = 0;
  let seen = false;
  const model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    seen ||= body.messages.some(({ role, content }) => role === "tool" && content.includes("known-evidence"));
    const id = `evidence-call-${++calls}`;
    const budgetNotices = body.messages.filter(({ role, content }) =>
      role === "user" && typeof content === "string" && content.includes("Hyperbot turn budget:"));
    if (!gaia) {
      if (calls <= 10) assert.equal(budgetNotices.length, 0);
      if (calls === 11) {
        assert.equal(budgetNotices.length, 1);
        assert.match(budgetNotices[0].content, /2 tool iterations remain before the limit \(12\)/);
        if (converge) {
          return modelReply(res, body, { role: "assistant", content: "Converged on turn-budget warning." },
            { id, model: "run-limit-fixture" });
        }
      }
      if (calls >= 12) {
        assert.equal(budgetNotices.length, 2);
        assert.match(budgetNotices[1].content, /FINAL iteration before the limit \(12\)/);
      }
    }
    if (gaia && calls === 66) {
      return modelReply(res, body, { role: "assistant", content: "Research crossed the previous limit." },
        { id, model: "run-limit-fixture" });
    }
    if (finalize && !body.tools?.length) {
      assert(body.messages.some(({ content }) => typeof content === "string" && content.includes("tool iteration limit has been reached")));
      return modelReply(res, body, { role: "assistant", content: "Known evidence collected. Further checks are incomplete." },
        { id, model: "run-limit-fixture" });
    }
    modelReply(res, body, { role: "assistant", content: null, tool_calls: [{
      id, type: "function", function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: artifactId }) },
    }] }, { id, model: "run-limit-fixture" });
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => model.close(resolve)));
  const apiToken = randomUUID();
  const workerToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "run-limit-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const extension = join(directory, "finalize.mjs");
  const source = new URL("../packages/agent-core/dist/index.js", import.meta.url).href;
  await writeFile(extension, `import { nativeFinalizationPlugin, nativeToolIterationsPlugin } from ${JSON.stringify(source)};
    export default { apiVersion: 1, id: "finalization-fixture", version: "1", plugins: [nativeToolIterationsPlugin(12)${finalize ? ", nativeFinalizationPlugin" : ""}] };`);
  const profile = await writeProfile(directory, [gaia ? resolve("examples/gaia-validation-tools.mjs") : extension], [], "personal");
  const host = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PORT: "0", HYPERBOT_PROFILE: profile, HYPERBOT_DB: join(directory, "state.sqlite"),
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(host.address, apiToken);
  const bot = await client.createBot("Limit fixture", "Use the specified attachment.");
  artifactId = (await client.uploadArtifact("evidence.txt", new Blob(["known-evidence"]), randomUUID())).id;
  const run = await client.createRun(bot.id, "Use the attachment", randomUUID(), { artifactIds: [artifactId] });
  const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(gaia ? 105_000 : 22_000));
  if (gaia) {
    assert.equal(result.output, "Research crossed the previous limit.", worker.diagnostics());
    assert.equal(calls, 66);
  } else if (converge) {
    assert.equal(result.output, "Converged on turn-budget warning.", worker.diagnostics());
    assert.equal(result.state, "succeeded");
    assert.equal(calls, 11);
  } else if (finalize) {
    assert.equal(result.output, "Known evidence collected. Further checks are incomplete.", worker.diagnostics());
    assert.equal(result.state, "succeeded");
  } else {
    assert.equal(result.state, "failed");
    assert.equal(result.error, "agent_iteration_limit", `${calls} calls\n${worker.diagnostics()}`);
  }
  assert.equal(seen, true);
}
