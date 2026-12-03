import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createChatApp } from "../../apps/chat/dist/server.js";
import { Store } from "../../packages/persistence/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { documentation, emailTool, fixtureAnswer, gaiaExtension } from "./gaia-fixtures.mjs";
import { modelReply } from "./openai.mjs";
import { start, stop } from "./process.mjs";
import { writeProfile } from "./profiles.mjs";

export const browserGaia = {
  code: "GAIA-CODE. Read the attached specification, implement totalInCents(rows), and save the JavaScript source as invoice.js. Confirm after approval.",
  web: "GAIA-WEB. Search for the Python 3.12 pathlib documentation. Which named argument of Path.read_text selects the encoding? Cite the returned documentation URL exactly.",
  webLive: "GAIA-WEB-LIVE. Search the official Python 3 pathlib documentation. Which named argument of Path.read_text selects the encoding? Cite the returned documentation URL exactly.",
  mail: "GAIA-MAIL. Search Gmail for the confirmed Orchid order from ops@example.org. Return only its shipment reference.",
  gmail: 'GAIA-GMAIL. from:ops@example.org subject:"Orchid order confirmed"',
  webEmpty: "GAIA-WEB-EMPTY. Search, then report if no official Python 3.12 documentation is found.",
  joined: "GAIA-JOIN. Search Gmail for the confirmed Orchid order and read the attached price list. Return SHIPMENT-REFERENCE | GBP 0.00 using the actual reference and total.",
};

export async function startGaiaBrowser(t, { liveSearch = false, liveMail = false, seedMailbox = true,
  existingGmailDatabase, existingGmailAccount, accessKey = "gaia-browser-fixture-access" } = {}) {
  assert(!(existingGmailDatabase && existingGmailAccount), "Choose one source for the preauthorized Gmail account");
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-gaia-browser-"));
  const tasks = [
    ["Code exercise", browserGaia.code, "invoice-rules.txt"],
    ["Web lookup", browserGaia.web],
    ["Web no match", browserGaia.webEmpty],
    ["Mail lookup", browserGaia.mail],
    ["Mail and file", browserGaia.joined, "catalog.txt"],
    ["Gmail authorization", browserGaia.gmail],
  ];
  const reference = "SHIP-" + randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  const database = join(directory, "state.sqlite");
  const mailCallback = join(directory, "mail-callback.txt");
  const mailCalls = join(directory, "mail-calls.jsonl");
  const model = "gaia-browser-model";
  let chat, worker, api;
  const callbackProxy = liveMail ? createServer(async (request, response) => {
    const url = new URL(request.url, api?.address ?? "http://127.0.0.1");
    if (!api || request.method !== "GET" || url.pathname !== "/v1/connections/callback") {
      response.writeHead(404).end();
      return;
    }
    try {
      const upstream = await fetch(url);
      response.writeHead(upstream.status, Object.fromEntries(upstream.headers)).end(await upstream.text());
    } catch {
      response.writeHead(502).end();
    }
  }) : undefined;
  if (callbackProxy) await new Promise((resolve) => callbackProxy.listen(0, "127.0.0.1", resolve));
  const callbackBase = callbackProxy ? `http://127.0.0.1:${callbackProxy.address().port}` : "http://127.0.0.1";
  const upstream = createServer(async (request, response) => {
    try {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      if (request.url === "/v1/tools/search") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: body.query.includes("no matching source") ? [] : [
          { title: "Python 3.12 pathlib documentation", url: documentation, snippet: "Path.read_text(encoding=None, errors=None)" },
        ] }));
      } else modelReply(response, body, fixtureAnswer(body), { model, id: randomUUID() });
    } catch (error) {
      t.diagnostic?.(error.message);
      response.writeHead(500).end();
    }
  });
  t.after(async () => {
    await chat?.close();
    if (callbackProxy) {
      callbackProxy.closeAllConnections();
      await new Promise((resolve) => callbackProxy.close(resolve));
    }
    if (api) await stop(api.child);
    if (worker) await stop(worker.child);
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  if (existingGmailDatabase) {
    assert(liveMail, "An existing Gmail connection requires the live connector");
    const schema = new Store(database);
    schema.close();
    const source = new DatabaseSync(existingGmailDatabase, { readOnly: true });
    const target = new DatabaseSync(database);
    try {
      const connections = source.prepare(`SELECT id, owner_id, toolkit, auth_config_id, remote_account_id, status, connected_at
        FROM connector_accounts WHERE owner_id = 'local-owner' AND toolkit = 'gmail' AND status = 'active'`).all();
      assert.equal(connections.length, 1, "Expected one active Gmail connection owned by the local owner");
      const row = connections[0];
      target.prepare(`INSERT INTO connector_accounts
        (id, owner_id, toolkit, auth_config_id, remote_account_id, status, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.owner_id, row.toolkit, row.auth_config_id, row.remote_account_id, row.status, row.connected_at);
    } finally {
      source.close();
      target.close();
    }
  }
  if (existingGmailAccount) {
    const schema = new Store(database);
    try {
      schema.db.prepare("INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO NOTHING")
        .run(existingGmailAccount.userId, "Gmail test user");
    } finally { schema.close(); }
  }
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const extension = join(directory, "extension.mjs");
  await writeFile(extension, gaiaExtension(new URL("../../packages/web-search/dist/index.js", import.meta.url).href,
    { baseURL: liveSearch ? undefined : origin, mailCallback, mailCalls, liveMail }, reference));
  await writeFile(join(directory, "invoice-rules.txt"), "Each invoice line = quantity × unitCents × (100 − discountPercent) / 100. Default discountPercent to zero; round each line with Math.round and sum. Empty rows total zero.");
  await writeFile(join(directory, "catalog.txt"), "ORCHID: GBP 30.00 per unit. TULIP: GBP 18.00 per unit. No shipping fee.");
  if (liveMail) assert(process.env.HYPERBOT_COMPOSIO_API_KEY, "Set the Composio project credential");
  const profile = await writeProfile(directory, [extension], ["desktop-cua"], "personal");
  const token = randomUUID();
  const workerToken = randomUUID();
  worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_MODEL: model, HYPERBOT_MODEL_KEY: "gaia-fixture", HYPERBOT_MODEL_URL: origin + "/v1",
  }, "Hyperbot worker listening at ");
  const searchKey = liveSearch ? process.env.DEEPSEEK_API_KEY : "gaia-fixture";
  assert(searchKey, "The live browser search needs DEEPSEEK_API_KEY");
  api = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_PROFILE: profile, HYPERBOT_DB: database, HYPERBOT_PUBLIC_URL: callbackBase,
    HYPERBOT_COMPOSIO_API_KEY: liveMail ? process.env.HYPERBOT_COMPOSIO_API_KEY : "", DEEPSEEK_API_KEY: searchKey,
    HYPERBOT_COMPOSIO_TOOLKITS: liveMail && !existingGmailAccount ? ""
      : JSON.stringify({ gmail: { authConfigId: existingGmailAccount?.authConfigId ?? "gaia-gmail", tools: { [emailTool]: "read" } } }),
  }, "Hyperbot API listening at ");
  const admin = new HyperbotClient(api.address, token);
  let ownerId;
  let applicationId;
  let credential = token;
  if (!existingGmailDatabase) {
    ownerId = existingGmailAccount?.userId ?? (await admin.createUser("GAIA Browser")).id;
    const application = await admin.createApplication("GAIA Browser", ["bots", "connections"]);
    applicationId = application.id;
    credential = await admin.issueAppCredential(application.id, ownerId);
  }
  const client = new HyperbotClient(api.address, credential);
  let connectionId;
  async function approveFixtureConnection({ valid = true } = {}) {
    const callback = new URL(await readFile(mailCallback, "utf8"));
    const local = new URL(callback.pathname + callback.search, api.address);
    local.searchParams.set("status", "success");
    local.searchParams.set("connected_account_id", valid ? `gaia-mail-${ownerId}` : "unrelated-account");
    const result = await fetch(local);
    await result.body.cancel();
    return result.status;
  }
  if (existingGmailAccount) {
    const { remoteId, authConfigId } = existingGmailAccount;
    const state = randomBytes(32).toString("base64url");
    const store = new Store(database);
    try {
      store.connections.saveLink(randomUUID(), state, { userId: ownerId, appId: applicationId }, "gmail",
        authConfigId, remoteId, Date.now() + 60_000);
    } finally { store.close(); }
    const callback = new URL("/v1/connections/callback", api.address);
    callback.search = new URLSearchParams({ hb_state: state, status: "success", connected_account_id: remoteId });
    const verified = await fetch(callback, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    await verified.body?.cancel();
    assert.equal(verified.status, 200, "Hyperbot could not verify the preauthorized test Gmail account");
  } else if (!liveMail && seedMailbox) {
    const link = await client.connectToolkit("gmail");
    assert.equal(await approveFixtureConnection(), 200);
    ({ connectionId } = await client.connectionLinkStatus(link.id));
  }
  for (const [name] of liveMail ? [["Gmail authorization"]] : tasks) {
    const bot = await client.createBot(name, "Complete the scenario using the provided tools.");
    if (name === "Code exercise") await client.setBotTool(bot.id, "save_text_artifact", true);
    if (name.startsWith("Web ")) await client.setBotTool(bot.id, "web_search", true);
    if (connectionId && name.startsWith("Mail")) await client.grantConnection(connectionId, { botId: bot.id, tool: emailTool });
  }
  chat = createChatApp({ baseUrl: api.address, credential, accessKey });
  const address = await chat.listen({ host: "127.0.0.1", port: 0 });
  return { address, accessKey, directory, reference, client, approveFixtureConnection, mailCalls };
}
