import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { checkInvoice, documentation, emailTool, fixtureAnswer, gaiaExtension, python3Pathlib, python312Pathlib } from "./support/gaia-fixtures.mjs";
import { modelReply } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";
import { writeProfile } from "./support/profiles.mjs";

const liveWeb = process.env.HYPERBOT_GAIA_LIVE_WEB === "1";
if (liveWeb && existsSync(".env")) process.loadEnvFile();

async function localServer(t, respond) {
  const server = createServer(async (request, response) => {
    try { await respond(JSON.parse(Buffer.concat(await Array.fromAsync(request))), response); }
    catch (error) { response.writeHead(500).end(); t.diagnostic(error.message); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function completedTools(path, runId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT name, parameters, content FROM tool_calls WHERE run_id = ? AND status = 'complete' ORDER BY rowid")
      .all(runId).map(({ parameters, ...row }) => ({ ...row, parameters: JSON.parse(parameters) }));
  } finally { db.close(); }
}

test("GAIA-style workflows through the Hyperbot API", { timeout: 200_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-gaia-"));
  const database = join(directory, "state.sqlite");
  const mailCallback = join(directory, "mail-callback.txt");
  const reference = `SHIP-${randomBytes(4).toString("hex").toUpperCase()}`;
  let server, worker;
  t.after(async () => {
    if (server) await stop(server.child);
    if (worker) await stop(worker.child);
    await rm(directory, { recursive: true, force: true });
  });

  const model = {
    model: "gaia-fixture", key: "gaia-loopback-model",
    url: new URL(`${await localServer(t, (body, response) => modelReply(response, body, fixtureAnswer(body),
      { model: "gaia-fixture", id: randomUUID() }))}/v1`),
  };
  const searchKey = liveWeb ? process.env.DEEPSEEK_API_KEY : "gaia-loopback-search";
  assert(searchKey, "Set DEEPSEEK_API_KEY for the real web scenario");
  const searchBase = liveWeb ? undefined : await localServer(t, (body, response) => {
    assert.match(body.query, /pathlib.*read_text|read_text.*pathlib/i);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: [
      { url: documentation, title: "pathlib — Python 3.12 documentation", snippet: "Path.read_text(encoding=None, errors=None) opens a file and returns decoded text." },
    ] }));
  });
  const extension = join(directory, "gaia-extensions.mjs");
  await writeFile(extension, gaiaExtension(new URL("../packages/web-search/dist/index.js", import.meta.url).href, {
    baseURL: searchBase, mailCallback,
  }, reference));
  const profile = await writeProfile(directory, [extension], ["desktop-cua"], "personal");
  const workerToken = randomUUID();
  const token = randomUUID();
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_MODEL: model.model, HYPERBOT_MODEL_KEY: model.key, HYPERBOT_MODEL_URL: model.url.href,
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken,
  }, "Hyperbot worker listening at ");
  async function boot() {
    server = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_API_TOKEN: token, HYPERBOT_PORT: "0", HYPERBOT_PROFILE: profile, HYPERBOT_DB: database,
      HYPERBOT_WORKER_URL: worker.address, HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_PUBLIC_URL: "http://127.0.0.1",
      HYPERBOT_COMPOSIO_TOOLKITS: JSON.stringify({ gmail: { authConfigId: "gaia-gmail", tools: { [emailTool]: "read" } } }),
      DEEPSEEK_API_KEY: searchKey,
    }, "Hyperbot API listening at ");
    return new HyperbotClient(server.address, token);
  }
  let admin = await boot();
  const modelScope = await admin.createApplication("GAIA evaluation", ["bots", "connections"]);
  const reader = await admin.createUser("GAIA inbox owner");
  const credential = await admin.issueAppCredential(modelScope.id, reader.id);
  let client = new HyperbotClient(server.address, credential);
  const bot = await client.createBot("GAIA assistant", "Use available tools to retrieve evidence before answering. Follow the requested output format.");
  const upload = (name, text) => client.uploadArtifact(name, new Blob([text], { type: "text/plain" }), randomUUID());
  async function send(prompt, artifactIds = []) {
    const chat = await client.createConversation(bot.id);
    const { runs: [run] } = await client.postMessage(chat.id, { input: prompt, artifactIds }, randomUUID());
    return run;
  }
  async function finish(run) {
    const final = await client.waitForRun(run.id, undefined, AbortSignal.timeout(45_000));
    assert.equal(final.state, "succeeded", final.error);
    return final.output?.trim();
  }

  await t.test("L1 code delivery reads a specification, waits for approval and passes five executable tests", async () => {
    await client.setBotTool(bot.id, "save_text_artifact", true);
    const requirements = await upload("invoice-rules.txt", "Compute the invoice total in integer cents. Each row has quantity and unitCents, and optional discountPercent (default zero). Round each discounted line with Math.round before summing. An empty invoice totals zero.");
    const run = await send("GAIA-CODE. Read the attached invoice specification. Implement a standalone JavaScript function named totalInCents(rows), with no imports or exports, and save only the source code in invoice.js using the save tool. After approval, confirm it was saved.", [requirements.id]);
    const signal = AbortSignal.timeout(45_000);
    let approval;
    while (!approval) {
      [approval] = await client.listActions(run.id);
      if (!approval) {
        const current = await client.getRun(run.id);
        assert(["queued", "running", "waiting_user"].includes(current.state), `Run ended before approval: ${current.state} ${current.error ?? ""}`);
        await delay(60, undefined, { signal });
      }
    }
    assert.equal(approval.toolName, "save_text_artifact");
    assert.deepEqual(await client.listArtifacts(run.id), []);
    const beforeApproval = completedTools(database, run.id);
    assert(beforeApproval.some(({ name, parameters }) => name === "read_artifact" && parameters.artifact_id === requirements.id));
    await stop(server.child);
    admin = await boot();
    client = new HyperbotClient(server.address, credential);
    assert.equal((await client.listActions(run.id))[0].id, approval.id);
    await client.resolveAction(approval.id, { decision: "approve" });
    await finish(run);
    const artifacts = await client.listArtifacts(run.id);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].name, "invoice.js");
    checkInvoice(await (await client.downloadArtifact(artifacts[0].id)).text());
  });

  await t.test("L1 Web lookup cites an actual search result and returns the requested value", async () => {
    await client.setBotTool(bot.id, "web_search", true);
    const prompt = liveWeb
      ? "GAIA-WEB-LIVE. Search the official Python 3 pathlib documentation. Which named parameter of Path.read_text selects the text encoding? Cite the returned documentation URL exactly."
      : "GAIA-WEB. Use web_search to find the official Python 3.12 pathlib documentation. Which named parameter of Path.read_text selects the text encoding? Use the query 'Python 3.12 pathlib Path.read_text encoding site:docs.python.org'. Return the parameter and copy the matching source URL exactly as returned by web_search. Localized Python documentation is fine.";
    const run = await send(prompt);
    const answer = await finish(run);
    assert.match(answer, /\bencoding\b/);
    const searches = completedTools(database, run.id).filter(({ name }) => name === "web_search");
    const sources = searches.flatMap(({ content }) => JSON.parse(content).untrustedSources ?? []);
    const allowedSource = liveWeb ? python3Pathlib : python312Pathlib;
    assert(sources.some(({ url }) => allowedSource.test(url) && answer.includes(url)),
      `Cite an official pathlib URL returned by Search. Answer: ${answer}; retrieved: ${sources.map(({ url }) => url).join(", ")}`);
  });

  let connectionId;
  await t.test("L1 Mail search reads only a granted inbox and selects the confirmed sender and subject", async () => {
    const blocked = await send("GAIA-MAIL. If Gmail is unavailable, say Mailbox unavailable. Never guess a shipment reference.");
    assert(!(await finish(blocked)).includes(reference), "An ungranted run must not expose the shipment reference");
    assert(!completedTools(database, blocked.id).some(({ name }) => name === emailTool));
    const link = await client.connectToolkit("gmail");
    const fixtureCallback = new URL(await readFile(mailCallback, "utf8"));
    const callback = new URL(fixtureCallback.pathname + fixtureCallback.search, server.address);
    callback.searchParams.set("status", "success");
    callback.searchParams.set("connected_account_id", `gaia-mail-${reader.id}`);
    assert.equal((await fetch(callback)).status, 200);
    const connection = await client.connectionLinkStatus(link.id);
    assert.equal(connection.status, "active");
    connectionId = connection.connectionId;
    await client.grantConnection(connectionId, { botId: bot.id, tool: emailTool });
    const run = await send("GAIA-MAIL. Search the connected Gmail inbox for the confirmed Orchid order from ops@example.org. Ignore promotions and pending drafts. Return only the shipment reference.");
    const output = await finish(run);
    assert.equal(output, reference);
    assert(completedTools(database, run.id).some(({ name }) => name === emailTool));
  });

  await t.test("L2 joins an authorized email and attached prices, then enforces revocation", async () => {
    assert(connectionId, "The inbox must be connected for the join");
    const priceList = await upload("catalog.txt", "ORCHID: GBP 30.00 per unit. TULIP: GBP 18.00 per unit. All prices include tax. No shipping fee.");
    const run = await send("GAIA-JOIN. Find the confirmed Orchid order from ops@example.org using Gmail and read the attached catalog. Multiply its confirmed quantity by its listed unit price. Reply exactly in the format SHIPMENT-REFERENCE | GBP 0.00, replacing the placeholders.", [priceList.id]);
    assert.equal(await finish(run), `${reference} | GBP 90.00`);
    const receipts = completedTools(database, run.id);
    assert(receipts.some(({ name }) => name === emailTool));
    assert(receipts.some(({ name, parameters }) => name === "read_artifact" && parameters.artifact_id === priceList.id));
    const [grant] = await client.listConnectionGrants(connectionId);
    await client.removeConnectionGrant(connectionId, grant.id);
    const after = await send("GAIA-MAIL. If Gmail is unavailable, say Mailbox unavailable. Never guess a shipment reference.");
    assert(!(await finish(after)).includes(reference), "Revocation must keep the shipment reference out of later runs");
    assert(!completedTools(database, after.id).some(({ name }) => name === emailTool));
  });
});
