import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import { agentServices, toolServices } from "../packages/core/dist/index.js";
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { deepSeekSearchPlugin, webSearchService, webSearchToolPlugin } from "../packages/web-search/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

test("native research reuses a run's evidence and gives search and reading separate limits", async t => {
  const firstUrl = "https://example.net/research";
  let queried = 0;
  let read = 0;
  const fixtures = {
    id: "research-fixtures", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(host) {
      host.provide(agentServices.runtime, {
        async readWebpage(url) {
          read++;
          return { status: "ok", url, title: "Source", text: "Evidence", truncated: false };
        },
      });
      host.provide(webSearchService, {
        id: "fixture",
        async search() {
          queried++;
          return { status: "ok", sources: [{ url: firstUrl, title: "Source", snippet: "Excerpt", date: "" }] };
        },
      });
    },
  };
  const host = await activatePlugins([fixtures, webSearchToolPlugin({ nativeReader: true, searchQueries: 1, fetchedPages: 1 })]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.registered);
  const context = { runId: randomUUID(), signal: AbortSignal.timeout(3_000) };
  const execute = async (name, input, active = context) => JSON.parse((await provider.execute(name, input, active)).content);
  const first = await execute("web_search", { queries: ["Find the source"] });
  assert.equal(first.research.newSources, 1);
  const repeat = await execute("web_search", { queries: ["find  the source"] });
  assert.equal(repeat.research.reusedQueries, 1);
  assert.equal(repeat.research.newSources, 0);
  assert.equal((await execute("web_search", { queries: ["Another query"] })).status, "retrieval_budget_exhausted");
  assert.equal(queried, 1);
  assert.equal((await execute("fetch_webpage", { url: firstUrl })).untrustedPage.text, "Evidence");
  assert.equal((await execute("fetch_webpage", { url: firstUrl + "#section" })).reused, true);
  assert.equal((await execute("fetch_webpage", { url: "https://example.com" })).status, "retrieval_budget_exhausted");
  assert.equal(read, 1);
  await execute("web_search", { queries: ["Find the source"] }, { ...context, runId: randomUUID() });
  assert.equal(queried, 2);
});

test("GAIA accepts fresh queries and pages after the evidence cache fills", async t => {
  const fixtures = { id: "uncapped-research", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(host) {
      host.provide(agentServices.runtime, { async readWebpage(url) {
        return { status: "ok", url, title: "Test", text: "Evidence", truncated: false };
      } });
      host.provide(webSearchService, { id: "fixture", async search(query) {
        return { status: "ok", sources: [{ url: "https://example.org/" + query, title: query, snippet: "Test" }] };
      } });
    },
  };
  const host = await activatePlugins([fixtures, webSearchToolPlugin({
    nativeReader: true, searchQueries: Infinity, fetchedPages: Infinity,
  })]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.registered);
  const scope = { runId: randomUUID(), signal: t.signal };
  for (let i = 0; i < 130; i++) {
    const search = JSON.parse((await provider.execute("web_search", { queries: [String(i)] }, scope)).content);
    assert.equal(search.status, "ok");
    assert.equal(search.research.remainingQueries, undefined);
    const page = JSON.parse((await provider.execute("fetch_webpage", { url: "https://example.org/" + i }, scope)).content);
    assert.equal(page.status, "ok");
    assert.equal(page.remainingPages, undefined);
  }
});

test("independent search queries share a bounded result without losing their lower-ranked evidence", async t => {
  const sources = {
    id: "batch-search", version: "1", provides: [webSearchService],
    activate(host) {
      host.provide(webSearchService, {
        id: "fixture",
        async search(query, limit) {
          return { status: "ok", sources: Array.from({ length: limit }, (_, rank) => ({
            title: query + rank, url: `https://example.com/${query}/${rank}`, snippet: "a".repeat(420), date: "",
          })) };
        },
      });
    },
  };
  const host = await activatePlugins([sources, webSearchToolPlugin()]);
  t.after(() => host.close());
  const [{ value: provider }] = host.collect(toolServices.registered);
  async function search(queries) {
    const reply = await provider.execute("web_search", { queries }, { runId: randomUUID(), signal: AbortSignal.timeout(3000) });
    return JSON.parse(reply.content).untrustedSources;
  }
  assert.equal((await search(["alpha"])).length, 5);
  const two = await search(["alpha", "beta"]);
  assert.equal(two.length, 10);
  assert.deepEqual(two.slice(-2).map(source => source.title), ["alpha4", "beta4"]);
  const four = await search(["alpha", "beta", "gamma", "delta"]);
  assert.deepEqual(four.slice(0, 4).map(source => source.title), ["alpha0", "beta0", "gamma0", "delta0"]);
  assert(four.length > 10 && four.length < 20 && JSON.stringify(four).length <= 8000);
});

test("native webpage reader refuses non-public URLs before extraction", { timeout: 15_000 }, async t => {
  const token = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: token, HYPERBOT_MODEL: "fixture",
    HYPERBOT_MODEL_URL: "https://example.com", HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const reader = new WorkerRuntime(new URL(worker.address), token);
  const signal = AbortSignal.timeout(3_000);
  for (const url of ["http://127.0.0.1/", "http://localhost/", "https://user:pass@example.com/"]) {
    const result = await reader.readWebpage(url, signal);
    assert.equal(result.status, "unavailable");
    assert.equal(result.text, "");
    assert.deepEqual(await reader.downloadPublicFile(url, signal), { status: "unavailable" });
  }
});

test("DeepSeek search uses the configured endpoint and current credential", async (t) => {
  const sent = [];
  const upstream = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    sent.push({ path: req.url, key: req.headers.authorization, body });
    if (body.query === "redirect") {
      res.writeHead(302, { location: "/unexpected" }).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ results: [{ title: "Official source", url: "https://example.org/reference",
      snippet: "Evidence", date: null, content: "Full article" }] }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  let key;
  const baseURL = `http://127.0.0.1:${upstream.address().port}/gateway/v1/`;
  const host = await activatePlugins([deepSeekSearchPlugin({ apiKey: () => key, baseURL })]);
  t.after(() => host.close());
  const provider = host.require(webSearchService);
  const signal = AbortSignal.timeout(8_000);
  assert.equal(provider.available(), false);
  assert.deepEqual(await provider.search("程序文档", 5, signal), { status: "missing_credentials", sources: [] });
  assert.deepEqual(sent, []);

  key = "fixture-credential";
  assert.equal(provider.available(), true);
  assert.deepEqual(await provider.search("程序文档", 5, signal), {
    status: "ok", sources: [{ title: "Official source", url: "https://example.org/reference", snippet: "Evidence", date: "" }],
  });
  key = "rotated-fixture";
  await assert.rejects(provider.search("redirect", 2, signal));
  assert.deepEqual(sent, [
    { path: "/gateway/v1/tools/search", key: "Bearer fixture-credential", body: { query: "程序文档", count: 5, need_content: false } },
    { path: "/gateway/v1/tools/search", key: "Bearer rotated-fixture", body: { query: "redirect", count: 2, need_content: false } },
  ]);
  assert.throws(() => deepSeekSearchPlugin({ apiKey: () => key, baseURL: "http://public.example" }), /Search Base URL/);
});

test("a profile-provided search reaches PersistentAgent only for enabled Bots", { timeout: 35_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-search-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const extension = join(directory, "search.mjs");
  await writeFile(extension, `
import { webSearchService, webSearchToolPlugin } from ${JSON.stringify(new URL("../packages/web-search/dist/index.js", import.meta.url).href)};
export default { apiVersion: 1, id: "test-web-search", version: "1", plugins: [{
  id: "test-search-provider", version: "1", provides: [webSearchService],
  activate(host) {
    host.provide(webSearchService, {
      id: "fixture",
      async search(query, limit, signal) {
        signal.throwIfAborted();
        if (query !== "TaskGroup" || limit !== 5) throw new Error("Unexpected search request");
        const source = { title: "Task groups", url: "https://example.org/task-groups", snippet: "Search result excerpt", date: "" };
        return { status: "ok", sources: [source, { ...source, url: source.url + "#examples" },
          { ...source, url: "javascript:alert(1)" }] };
      },
    });
  },
}, webSearchToolPlugin()] };
`);
  const profile = await writeProfile(directory, [extension], [], "personal");
  const exposed = [];
  const toolReplies = [];
  const model = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const toolNames = body.tools?.map(({ function: tool }) => tool.name) ?? [];
    const offered = toolNames.includes("web_search");
    assert.equal(toolNames.includes("download_public_file"), offered);
    const reply = body.messages.findLast(({ role }) => role === "tool");
    exposed.push(offered);
    let message = { role: "assistant", content: "Search unavailable." };
    if (reply) {
      toolReplies.push(JSON.parse(reply.content));
      message.content = "https://example.org/task-groups";
    } else if (offered) {
      message = { role: "assistant", content: null, tool_calls: [{
        id: "search-task-groups", type: "function", function: { name: "web_search", arguments: '{"queries":["TaskGroup","TaskGroup"]}' },
      }] };
    }
    modelReply(res, body, message, { id: randomUUID(), model: "search-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    model.closeAllConnections();
    return new Promise((resolve) => model.close(resolve));
  });
  const token = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_MODEL: "search-fixture", HYPERBOT_MODEL_KEY: "fixture", HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_WORKER_TOKEN: token, HYPERBOT_WORKER_PORT: "0",
  }, "Hyperbot worker listening at ");
  const serverToken = randomUUID();
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PROFILE: profile, HYPERBOT_DB: join(directory, "state.sqlite"), HYPERBOT_PORT: "0",
    HYPERBOT_API_TOKEN: serverToken, HYPERBOT_WORKER_TOKEN: token, HYPERBOT_WORKER_URL: worker.address,
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(server.address, serverToken);
  const bot = await client.createBot("Researcher", "Find a source.");
  const other = await client.createBot("Writer", "Write short replies.");
  async function run(botId) {
    const job = await client.createRun(botId, "Find the TaskGroup reference.", randomUUID());
    const result = await client.waitForRun(job.id, undefined, AbortSignal.timeout(9_000));
    assert.equal(result.state, "succeeded", result.error);
    return result.output;
  }
  assert.equal(await run(bot.id), "Search unavailable.");
  await client.setBotTool(bot.id, "web_search", true);
  assert.equal(await run(bot.id), "https://example.org/task-groups");
  assert.equal(await run(other.id), "Search unavailable.");
  assert.deepEqual(exposed, [false, true, true, false]);
  assert.deepEqual(toolReplies, [{ status: "ok", untrustedSources: [
    { title: "Task groups", url: "https://example.org/task-groups", snippet: "Search result excerpt", date: "" },
  ] }]);
});

test("the published DSH tool merges native DeepSeek searches and renders results for the Bot", async t => {
  const { dshDeepSeekSearchPlugin } = await import("../packages/web-search/dist/index.js");
  let key;
  const queries = [];
  const server = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    assert.equal(req.url, "/anthropic/v1/messages");
    assert.equal(req.headers["x-api-key"], "native-fixture");
    assert.equal(body.tools[0].type, "web_search_20250305");
    const q = body.messages[0].content[0].text.split(" ").at(-1);
    queries.push(q);
    res.end(JSON.stringify({ content: [{ type: "web_search_tool_result",
      content: [{ type: "web_search_result", title: q, url: "https://example.org/" + q, snippet: "fixture" }] }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const host = await activatePlugins([
    dshDeepSeekSearchPlugin({ apiKey: () => key, baseURL: "http://127.0.0.1:" + server.address().port + "/anthropic/v1/" }),
    webSearchToolPlugin({ dshOutput: true }),
  ]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  assert.equal(tool.available("web_search"), false);
  key = "native-fixture";
  assert.equal(tool.available("web_search"), true);
  const scope = { runId: randomUUID(), signal: AbortSignal.timeout(3000) };
  const out = await tool.execute("web_search", { queries: ["alpha", "beta", "alpha"] }, scope);
  assert.deepEqual(queries.sort(), ["alpha", "beta"]);
  assert.match(out.content, /^External web content/);
  assert.doesNotMatch(out.content, /Cite the relevant URLs/);
  assert.match(out.content, /https:\/\/example\.org\/beta/);
});

test("batch webpage artifacts retain ordered extended evidence and respect the shared page budget", async t => {
  const calls = [];
  let active = 0, peak = 0;
  const host = await activatePlugins([{
    id: "batch-reader", version: "1", provides: [agentServices.runtime, webSearchService],
    activate(services) {
      services.provide(webSearchService, { id: "fixture", async search() { return { status: "ok", sources: [] }; } });
      services.provide(agentServices.runtime, { async readWebpage(url, _signal, extended) {
        calls.push(url);
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        if (url.endsWith("/missing")) throw Error("unavailable");
        return { status: "ok", url, title: "", text: extended ? "a".repeat(15000) + "tail" : "a".repeat(12000), truncated: !extended };
      } });
    },
  }, webSearchToolPlugin({ nativeReader: true, fetchedPages: 6 })]);
  t.after(() => host.close());
  const [{ value: tool }] = host.collect(toolServices.registered);
  const scope = { runId: randomUUID(), signal: AbortSignal.timeout(3_000) };
  const urls = ["one", "one#same", "two", "three", "four", "five", "missing", "over"].map(path => "https://example.net/" + path);
  await tool.execute("fetch_webpage", { url: urls[0] }, scope);
  const batch = await tool.execute("fetch_webpage", { urls }, scope);
  const rows = JSON.parse(batch.artifact.bytes.toString());
  assert.deepEqual(rows.map(row => row.requestedUrl), urls);
  assert(rows.slice(0, 6).every(row => row.untrustedPage.text.endsWith("tail") && !row.untrustedPage.truncated));
  assert.equal(rows[6].status, "unavailable");
  assert.equal(rows[7].status, "retrieval_budget_exhausted");
  assert(peak <= 4);
  assert.equal(calls.length, 7);
  assert.equal(JSON.parse(batch.content).remainingPages, 0);
});

test("reader distinguishes overlap across pages, empty records and transport errors", async () => {
  const { fetchPages } = await import("../packages/web-search/dist/page-tool.js");
  const { ResearchSessions } = await import("../packages/web-search/dist/research-progress.js");
  const progress = new ResearchSessions().forRun("fixture");
  const pages = [[{id: "a"}], [{id: "a"}, {id: "b"}], [], null];
  const check = async page => {
    const url = "https://example.test/records?page=" + page;
    const records = pages[page];
    const read = async () => ({ status: records ? "ok" : "unavailable", url, title: "", truncated: false,
      text: records ? JSON.stringify({notes: records}) : "", ...(records ? {} : { reason: "http_status", httpStatus: 429 }) });
    return JSON.parse((await fetchPages(read, progress, Infinity, { url }, new AbortController().signal)).content);
  };
  assert.equal((await check(0)).evidence.new, 1);
  assert.deepEqual((await check(1)).evidence, { kind: "records", observed: 2, new: 1 });
  assert.equal((await check(2)).evidence.observed, 0);
  assert.equal((await check(3)).httpStatus, 429);
});
