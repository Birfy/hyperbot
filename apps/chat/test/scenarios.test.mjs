import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { ComposioProvider, readConnectorPolicy } from "../../../packages/composio/dist/gateway.js";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/store.js";
import { FeatureSwitches } from "../../../packages/persistence/dist/features.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { recordedContext } from "../../../tests/support/browser-recording.mjs";
import { createChatApp } from "../dist/server.js";
import { scenarios } from "./scenarios.mjs";

const accessKey = "scenario-fixture";
const token = "scenario-api-fixture";
const policy = readConnectorPolicy(JSON.stringify({
  gmail: { authConfigId: "fixture-gmail", tools: { GMAIL_FETCH_EMAILS: "read", GMAIL_SEND_EMAIL: "write" } },
  github: { authConfigId: "fixture-github", tools: { GITHUB_GET_A_REPOSITORY: "read" } },
}));
const modelCatalog = { async list() { return { defaultModelId: "fixture", models: [
  { id: "fixture", acceptsImages: true }, { id: "fixture-text", acceptsImages: false },
] }; } };
const finish = (runId, output) => ({ protocol: 1, runId, output });
const pending = (runId, name, parameters) => ({ protocol: 1, runId, continuation: "scenario",
  tools: [{ name, parameters, callId: "tool", interruptId: "tool" }] });
const runtime = {
  async execute({ runId, input }) {
    if (input === "Ask a choice") return pending(runId, "ask_user", { question: "Choose an output format", options: ["Text", "Markdown"] });
    if (input === "Ask a question") return pending(runId, "ask_user", { question: "What should I name the report?" });
    if (input === "Deliver a report") return pending(runId, "save_text_artifact", { name: "report.md", format: "markdown", text: "# Report\nVerified." });
    return finish(runId, `Completed: ${input}`);
  },
  async resume(runId, _continuation, [result]) { return finish(runId, `Tool result: ${result.content}`); },
};

async function fixture(t, entry) {
  const store = new Store(":memory:", entry.disable ? new FeatureSwitches(entry.disable) : undefined);
  let callback;
  let counter = 0;
  const connector = entry.connector ? new ComposioProvider(store, {
    async link(userId, config, url) {
      const remoteId = `fixture-${config}-${++counter}`;
      callback = { remoteId, url, userId };
      return { remoteId, url: "https://example.test/authorize" };
    },
    async isActive({ remoteId }) { return remoteId === callback?.remoteId; },
    async loadTool(slug) { return { toolkit: slug.split("_")[0].toLowerCase(), description: slug,
      parameters: { type: "object", properties: { query: { type: "string" } } } }; },
    async disableAccount() {},
  }, policy, new URL("http://127.0.0.1")) : undefined;
  const api = createApi({ store, token, connector, runtime, modelCatalog, memories: store, retriever: new KeywordMemories(),
    compressor: new RecentTurns(), logger: false });
  t.after(() => api.close());
  const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
  const sdk = new HyperbotClient(baseUrl, token);
  const applyLink = async () => {
    const url = new URL(new URL(callback.url).search, baseUrl + "/v1/connections/callback");
    url.searchParams.set("status", "success");
    url.searchParams.set("connected_account_id", callback.remoteId);
    const result = await fetch(url);
    assert.equal(result.status, 200);
    await result.body.cancel();
  };
  if (entry.linked) {
    const link = await sdk.connectToolkit("gmail");
    await applyLink();
    assert.equal((await sdk.connectionLinkStatus(link.id)).status, "active");
  }
  const atlas = entry.empty ? null : await sdk.createBot("Atlas", "Help with reports.", { enabledTools: ["ask_user", "save_text_artifact"] });
  const quill = entry.empty ? null : await sdk.createBot("Quill", "Review the results.");
  const group = entry.group ? await sdk.createGroup("Editorial team") : null;
  if (group && entry.members) for (const bot of [atlas, quill]) await sdk.addGroupMember(group.id, "bot", bot.id);
  const app = createChatApp({ baseUrl, credential: token, accessKey });
  t.after(() => app.close());
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  return { sdk, atlas, quill, group, address, accessKey, applyLink };
}

test("Recorded Chat acceptance", { timeout: 420_000 }, async (t) => {
  const browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined });
  t.after(() => browser.close());
  assert(scenarios.length > 50);
  assert.equal(new Set(scenarios.map(({ id }) => id)).size, scenarios.length);
  for (const entry of scenarios) {
    if (process.env.HYPERBOT_BROWSER_CASE && !new RegExp(process.env.HYPERBOT_BROWSER_CASE).test(entry.id)) continue;
    await t.test(`${entry.id} ${entry.title}`, { timeout: 18_000 }, async (caseTest) => {
      const state = await fixture(caseTest, entry);
      const recording = await recordedContext(browser, entry.id, entry.viewport && { viewport: entry.viewport });
      const page = await recording.context.newPage();
      page.setDefaultTimeout(4500);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const start = Date.now();
      let status = "failed";
      try {
        await page.goto(state.address);
        if (!entry.signedOut) {
          await page.getByLabel("Access key").fill(accessKey);
          await page.getByRole("button", { name: "Continue" }).click();
          await page.locator("#workspace").waitFor();
        }
        await entry.run(page, state);
        assert.deepEqual(errors, []);
        if (recording.directory && entry.screenshot) {
          await page.screenshot({ path: join(recording.directory, "screen.png") });
        }
        status = "passed";
      } catch (error) {
        if (recording.directory) await page.screenshot({ path: join(recording.directory, "failure.png") }).catch(() => {});
        throw error;
      } finally {
        await recording.close();
        if (recording.directory) await writeFile(join(recording.directory, "result.json"),
          JSON.stringify({ id: entry.id, title: entry.title, status, elapsedMs: Date.now() - start }, null, 2) + "\n");
      }
    });
  }
});
