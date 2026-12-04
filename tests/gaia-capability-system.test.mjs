import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

const model = "gaia-capability-fixture";
const source = "https://research.example.test";
const fixturePdf = Buffer.from("%PDF-1.6\nsynthetic public document\n");
const answer = (content) => ({ role: "assistant", content });
const call = (name, args) => ({ role: "assistant", content: null, tool_calls: [
  { id: "fixture-call", type: "function", function: { name, arguments: JSON.stringify(args) } },
] });

test("GAIA Python reader boundaries cover native extraction, archive scope and cancellation", { timeout: 55_000 }, async () => {
  await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", ["tests/support/worker-readers.test.py"],
    { timeout: 50_000 });
});

async function nativeSystem(t, respond, { webpageFixture = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-gaia-capability-"));
  const events = [];
  let worker, api;
  const upstream = createServer(async (req, res) => {
    try {
      if (req.method === "GET") {
        events.push(req.url);
        if (req.url === "/page") {
          return res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
            .end("<html><title>Public shipping notice</title><article><p>Verified shipping mark GAIA-407.</p></article></html>");
        }
        if (req.url === "/data.pdf") {
          return res.writeHead(200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename="reference.pdf"' })
            .end(fixturePdf);
        }
        return res.writeHead(429).end();
      }
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      const offered = (body.tools ?? []).map(({ function: definition }) => definition.name);
      const replies = body.messages.filter(({ role }) => role === "tool");
      const input = body.messages.findLast(({ role }) => role === "user")?.content;
      const message = respond({ input, offered, replies });
      modelReply(res, body, message, { id: randomUUID(), model });
    } catch (error) {
      t.diagnostic(String(error));
      res.writeHead(500).end();
    }
  });
  t.after(async () => {
    try {
      if (api) await stop(api.child);
      if (worker) await stop(worker.child);
    } finally {
      upstream.closeAllConnections();
      if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  let workerPath = "packages/agent-core/worker/worker.py";
  const extensions = [];
  if (webpageFixture) {
    // Replace only the HTTP transport for exact fixture URLs. Keep the actual Worker API,
    // parser subprocess, text extraction and file validation. Other URLs use the normal guard.
    const workerDirectory = new URL("../packages/agent-core/worker/", import.meta.url);
    workerPath = join(directory, "fixture-worker.py");
    await writeFile(workerPath, `
import sys
from contextlib import asynccontextmanager
from urllib.parse import urlsplit
sys.path.insert(0, ${JSON.stringify(decodeURIComponent(workerDirectory.pathname))})
import aiohttp
import webpage_reader
from worker import main

original = webpage_reader.public_response
routes = ${JSON.stringify(["/page", "/limited", "/data.pdf"].map(path => source + path))}

@asynccontextmanager
async def fixture_response(url, timeout):
    if url not in routes:
        async with original(url, timeout) as response:
            yield response
        return
    async with aiohttp.ClientSession() as session:
        async with session.get(${JSON.stringify(upstreamUrl)} + urlsplit(url).path) as response:
            if response.status != 200:
                raise webpage_reader.PublicResponseError("http_status", response.status)
            yield response

webpage_reader.public_response = fixture_response
main()
`);
    const plugin = join(directory, "fixture-web-extension.mjs");
    await writeFile(plugin, `
import { webSearchService, webSearchToolPlugin } from ${JSON.stringify(new URL("../packages/web-search/dist/index.js", import.meta.url).href)};
export default { apiVersion: 1, id: "fixture-web", version: "1", plugins: [{
  id: "fixture-web-provider", version: "1", provides: [webSearchService], activate(host) {
    host.provide(webSearchService, { id: "fixture", async search() { return { status: "ok", sources: [] }; } });
  }
}, webSearchToolPlugin({ nativeReader: true })] };
`);
    extensions.push(plugin);
  }
  const workerToken = randomUUID();
  const apiToken = randomUUID();
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", workerPath, {
    HYPERBOT_MODEL: model, HYPERBOT_MODEL_KEY: "local-fixture", HYPERBOT_MODEL_URL: upstreamUrl + "/v1",
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
  }, "Hyperbot worker listening at ");
  api = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_API_TOKEN: apiToken, HYPERBOT_PORT: "0",
    HYPERBOT_PROFILE: await writeProfile(directory, extensions, ["desktop-cua"], "personal"),
    HYPERBOT_COMPOSIO_API_KEY: "", DEEPSEEK_API_KEY: "",
    HYPERBOT_DB: join(directory, "state.sqlite"),
  }, "Hyperbot API listening at ");
  return { client: new HyperbotClient(api.address, apiToken), events };
}

async function finish(client, task) {
  const run = await client.waitForRun(task.id, undefined, AbortSignal.timeout(20_000));
  assert.equal(run.state, "succeeded", run.error);
  return run;
}

test("GAIA SDK reads native web evidence and downloads a scoped public file", { timeout: 55_000 }, async (t) => {
  const receipts = [];
  const { client, events } = await nativeSystem(t, ({ input, offered, replies }) => {
    if (replies.length) {
      receipts.push(replies[0].content);
      return answer("Checked the returned evidence.");
    }
    const tools = offered.filter(name => ["fetch_webpage", "download_public_file"].includes(name));
    if (!tools.length) return answer("No research tools granted.");
    assert.deepEqual(tools.sort(), ["download_public_file", "fetch_webpage"]);
    if (input.includes("binary")) return call("download_public_file", { url: source + "/data.pdf" });
    return call("fetch_webpage", { urls: [source + "/page", source + "/limited", "http://127.0.0.1/denied"] });
  }, { webpageFixture: true });
  const granted = await client.createBot("Researcher", "Read the requested source.");
  const ungranted = await client.createBot("Limited", "Read the requested source only when authorized.");
  for (const name of ["web_search", "fetch_webpage"]) await client.setBotTool(granted.id, name, true);
  const blocked = await client.createRun(ungranted.id, "Read the page.", randomUUID());
  assert.equal((await finish(client, blocked)).output, "No research tools granted.");
  assert.deepEqual(events, []);
  const read = await client.createRun(granted.id, "Read the batch.", randomUUID());
  await finish(client, read);
  const [batch] = await client.listArtifacts(read.id);
  assert.equal(batch.name, "web-pages.json");
  const pages = await (await client.downloadArtifact(batch.id)).json();
  assert.equal(pages[0].status, "ok");
  assert.match(pages[0].untrustedPage.text, /GAIA-407/);
  assert.deepEqual(pages.slice(1).map(({ status, reason, httpStatus, untrustedPage }) =>
    ({ status, reason, httpStatus, untrustedPage })), [
    { status: "unavailable", reason: "http_status", httpStatus: 429, untrustedPage: null },
    { status: "unavailable", reason: "invalid_source", httpStatus: undefined, untrustedPage: null },
  ]);
  assert.match(receipts[0], /"httpStatus":429/);

  const download = await client.createRun(granted.id, "Download the binary file.", randomUUID());
  await finish(client, download);
  const [file] = await client.listArtifacts(download.id);
  assert.equal(file.name, "reference.pdf");
  assert.deepEqual(Buffer.from(await (await client.downloadArtifact(file.id)).arrayBuffer()), fixturePdf);
  assert.deepEqual(events.sort(), ["/data.pdf", "/limited", "/page"]);
});

test("GAIA SDK delivers sandbox output once after approval and honors denial", {
  timeout: 80_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async (t) => {
  let artifactId;
  const { client } = await nativeSystem(t, ({ offered, replies }) => {
    if (replies.length) return answer(replies[0].content.includes("Artifact ID:") ? "Report prepared." : "Report declined.");
    assert(offered.includes("sandbox_python_file"));
    return call("sandbox_python_file", { artifact_ids: [artifactId], filename: "total.txt", delivery: "conversation", code: [
      "import csv, os",
      "from pathlib import Path",
      "assert os.geteuid() != 0",
      "with Path('inputs/1-input.csv').open() as source:",
      "    total = sum(int(row['value']) for row in csv.DictReader(source))",
      "Path('output/total.txt').write_text(str(total))",
    ].join("\n") });
  });
  const bot = await client.createBot("Calculator", "Calculate the total and return a report.");
  await client.setBotTool(bot.id, "sandbox_python_file", true);
  const artifact = await client.uploadArtifact("input.csv", new Blob(["value\n3\n7\n"]), randomUUID());
  artifactId = artifact.id;
  for (const decision of ["deny", "approve"]) {
    const task = await client.createRun(bot.id, "Prepare the report.", randomUUID(), { artifactIds: [artifactId] });
    const signal = AbortSignal.timeout(15_000);
    let approval;
    while (!approval) {
      [approval] = await client.listActions(task.id);
      if (!approval) await sleep(40, undefined, { signal });
    }
    assert.equal(approval.toolName, "sandbox_python_file");
    assert.deepEqual(await client.listArtifacts(task.id), []);
    const resolved = await client.resolveAction(approval.id, { decision });
    if (decision === "approve") assert.deepEqual(await client.resolveAction(approval.id, { decision }), resolved);
    const result = await finish(client, task);
    const files = await client.listArtifacts(task.id);
    if (decision === "deny") {
      assert.equal(result.output, "Report declined.");
      assert.deepEqual(files, []);
    } else {
      assert.equal(result.output, "Report prepared.");
      assert.deepEqual(files.map(file => file.name), ["total.txt"]);
      assert.equal(await (await client.downloadArtifact(files[0].id)).text(), "10");
    }
  }
});
