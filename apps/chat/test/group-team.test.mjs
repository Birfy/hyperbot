import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { chromium } from "playwright";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { modelReply } from "../../../tests/support/openai.mjs";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { start, stop } from "../../../tests/support/process.mjs";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { createChatApp } from "../dist/server.js";

test("the team runs private drafts in parallel and publishes only the coordinator reply", { timeout: 55_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-team-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const imports = ["group-routing", "group-team"].map(packageName =>
    JSON.stringify(pathToFileURL(resolve(`packages/${packageName}/dist/index.js`)).href));
  const extension = join(folder, "team.mjs");
  await writeFile(extension, `
    import { groupRoutingPlugin } from ${imports[0]};
    import { groupTeamPlugin } from ${imports[1]};
    export default { apiVersion: 1, id: "team-fixture", version: "1", plugins: [
      groupRoutingPlugin({ select(text, members) { return { kind: "coordinator", bot: members[0].id }; } }),
      groupTeamPlugin({ id: "team-fixture", version: "1", plan({ coordinatorId, memberBots, text }) {
        if (text === "Invalid proposal") return [{ botId: "outside-group", instruction: "should be rejected" }];
        return memberBots.filter(({ id }) => id !== coordinatorId).map(({ id, name }) => ({
          botId: id, instruction: "Private draft " + name + " for " + text, tools: ["save_text_artifact"],
        }));
      }, review({ instruction, revision }) {
        if (instruction.includes("Reviewer")) return { action: "reject" };
        if (instruction.includes("Prepare report") && !revision) return { action: "revise",
          instruction: "Private draft Scout for Prepare report revised" };
        return { action: "accept" };
      } }),
    ] };
  `);
  const release = Promise.withResolvers();
  const parallel = Promise.withResolvers();
  const cancellationStarted = Promise.withResolvers();
  const cancellationRelease = Promise.withResolvers();
  const started = new Set();
  const model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const texts = body.messages.filter(({ content }) => typeof content === "string").map(({ content }) => content).join("\n");
    const privateDraft = /Private draft (Scout|Reviewer) for (Prepare report|Cancel these drafts)/.exec(texts);
    const participation = texts.includes('"decision":"ignore|respond|intervene"');
    let content = "Coordinator synthesis";
    if (privateDraft) {
      started.add(privateDraft[1] + privateDraft[2]);
      if ([...started].filter(key => key.includes("Prepare report")).length >= 2) parallel.resolve();
      if (privateDraft[2] === "Prepare report") await release.promise;
      if (privateDraft[2] === "Cancel these drafts") {
        if ([...started].filter(key => key.includes("Cancel these drafts")).length >= 2) cancellationStarted.resolve();
        await cancellationRelease.promise;
      }
      assert(!body.tools?.some(({ function: tool }) => tool.name === "save_text_artifact"));
      content = texts.includes("Prepare report revised") ? "Scout revised value" : privateDraft[1] + " private value";
    } else if (participation) {
      content = '{"decision":"respond","effort":"quick","reason":"fixture"}';
    } else {
      assert.match(texts, /Scout revised value/);
      assert.doesNotMatch(texts, /Scout private value|Reviewer private value/);
      assert.match(texts, /Reviewer[^}]*unavailable/);
    }
    modelReply(res, body, { role: "assistant", content }, { id: randomUUID(), model: "team-fixture" });
  });
  await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
  t.after(() => { release.resolve(); cancellationRelease.resolve(); return new Promise(resolve => model.close(resolve)); });
  const apiToken = randomUUID();
  const workerToken = randomUUID();
  const accessKey = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "team-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "local-fixture",
  }, "Hyperbot worker listening at ");
  const profile = await writeProfile(folder, [extension]);
  const openHost = () => start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PORT: "0", HYPERBOT_PROFILE: profile, HYPERBOT_DB: join(folder, "state.sqlite"),
  }, "Hyperbot API listening at ");
  const host = await openHost();
  const client = new HyperbotClient(host.address, apiToken);
  const group = await client.createGroup("Research team");
  for (const name of ["Coordinator", "Scout", "Reviewer"]) {
    const bot = await client.createBot(name, "Respond within the role of this task.");
    await client.addGroupMember(group.id, "bot", bot.id);
  }
  await assert.rejects(() => client.postGroupMessage(group.id, { input: "Invalid proposal" }, randomUUID()), { status: 503 });
  assert.equal((await client.listGroupMessages(group.id)).length, 0);
  const chat = createChatApp({ baseUrl: host.address, credential: apiToken, accessKey });
  t.after(() => chat.close());
  const address = await chat.listen({ host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  const recording = await recordedContext(browser, "group-team");
  const page = await recording.context.newPage();
  page.setDefaultTimeout(12_000);
  await page.goto(`${address}/#group/${group.id}`);
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("textbox", { name: "Message" }).fill("Prepare report");
  await page.getByRole("button", { name: /^Send/ }).click();
  await page.getByText("0 of 2 drafts ready", { exact: true }).waitFor();
  await Promise.race([parallel.promise, new Promise((_, reject) => {
    const deadline = AbortSignal.timeout(10_000);
    deadline.addEventListener("abort", () => reject(new Error("Both drafts must start before either completes")), { once: true });
  })]);
  assert.equal((await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot").length, 0);
  release.resolve();
  await page.locator(".line.answer .message-content > .message-text:not([data-stream-output])")
    .filter({ hasText: /^Coordinator synthesis$/ }).waitFor();
  await page.getByText("1 of 2 drafts ready · 1 unavailable", { exact: true }).waitFor();
  const replies = (await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot");
  assert.deepEqual(replies.map(({ authorName, text }) => [authorName, text]), [["Coordinator", "Coordinator synthesis"]]);
  assert.equal((await client.groupChat(group.id)).runs[0].run.teamProgress.total, 2);
  const cancellation = await client.postGroupMessage(group.id, { input: "Cancel these drafts" }, randomUUID());
  await Promise.race([cancellationStarted.promise, new Promise((_, reject) => {
    AbortSignal.timeout(10_000).addEventListener("abort", () => reject(new Error("Cancellation fixture did not start")), { once: true });
  })]);
  assert.equal((await client.cancelRun(cancellation.runs[0].id)).state, "cancelled");
  cancellationRelease.resolve();
  await page.getByText("Cancelled", { exact: true }).waitFor();
  assert.equal((await client.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot").length, 1);
  await recording.close();
  await stop(host.child);
  const reopened = new HyperbotClient((await openHost()).address, apiToken);
  const afterRestart = await reopened.groupChat(group.id);
  assert.deepEqual(afterRestart.messages.filter(({ authorKind }) => authorKind === "bot").map(({ text }) => text),
    ["Coordinator synthesis"]);
  assert(afterRestart.runs.some(({ run }) => run.state === "succeeded"
    && run.teamProgress.completed === 1 && run.teamProgress.unavailable === 1));
  assert.equal((await reopened.getRun(cancellation.runs[0].id)).state, "cancelled");
});
