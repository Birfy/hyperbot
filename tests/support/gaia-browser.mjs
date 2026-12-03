import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatApp } from "../../apps/chat/dist/server.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { pdfWithText } from "./attachment-reader.mjs";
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

export async function startGaiaBrowser(t, { liveSearch = false, seedMailbox = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-gaia-browser-"));
  const accessKey = "gaia-browser-fixture-access";
  const tasks = [
    ["Code exercise", browserGaia.code, "invoice-rules.txt"],
    ["Web lookup", browserGaia.web],
    ["Web no match", browserGaia.webEmpty],
    ["Mail lookup", browserGaia.mail],
    ["Mail and file", browserGaia.joined, "catalog.txt"],
    ["Gmail authorization", browserGaia.gmail],
    ["Mail and invoices", "GAIA-PAYABLE. Reconcile the North warehouse purchases. Do not pay."],
    ["Refund review", "GAIA-REFUND. Reconcile this refund batch with the finance email. Do not send mail."],
  ];
  const reference = "SHIP-" + randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  const database = join(directory, "state.sqlite");
  const mailCallback = join(directory, "mail-callback.txt");
  const mailCalls = join(directory, "mail-calls.jsonl");
  const model = "gaia-browser-model";
  let chat, worker, api;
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
    if (api) await stop(api.child);
    if (worker) await stop(worker.child);
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const extension = join(directory, "extension.mjs");
  await writeFile(extension, gaiaExtension(new URL("../../packages/web-search/dist/index.js", import.meta.url).href,
    { baseURL: liveSearch ? undefined : origin, mailCallback, mailCalls }, reference));
  await writeFile(join(directory, "invoice-rules.txt"), "Each invoice line = quantity × unitCents × (100 − discountPercent) / 100. Default discountPercent to zero; round each line with Math.round and sum. Empty rows total zero.");
  await writeFile(join(directory, "catalog.txt"), "ORCHID: GBP 30.00 per unit. TULIP: GBP 18.00 per unit. No shipping fee.");
  await writeFile(join(directory, "refund-batch.csv"), "id,batch,pence\nT1,current,4990\nT2,current,4990\nT3,current,2010\nU9,previous,4990\n");
  await writeFile(join(directory, "purchase-invoices.pdf"), pdfWithText("INV17 30x18 CN17 -6 INV18 12x9"));
  await writeFile(join(directory, "warehouse-receipts.csv"), "id,order,quantity\nW17-A,PO-17,17\nW17-B,PO-17,7\n");
  await writeFile(join(directory, "warehouse-return.csv"), "id,order,quantity\nW17-B,PO-17,7\nW17-A,PO-17,17\nW17-R,PO-17,-2\n");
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
    HYPERBOT_PROFILE: profile, HYPERBOT_DB: database, HYPERBOT_PUBLIC_URL: "http://127.0.0.1",
    HYPERBOT_COMPOSIO_API_KEY: "", DEEPSEEK_API_KEY: searchKey,
    HYPERBOT_COMPOSIO_TOOLKITS: JSON.stringify({ gmail: { authConfigId: "gaia-gmail", tools: { [emailTool]: "read" } } }),
  }, "Hyperbot API listening at ");
  const admin = new HyperbotClient(api.address, token);
  const owner = await admin.createUser("GAIA Browser");
  const application = await admin.createApplication("GAIA Browser", ["bots", "connections"]);
  const credential = await admin.issueAppCredential(application.id, owner.id);
  const client = new HyperbotClient(api.address, credential);
  let connectionId;
  async function approveFixtureConnection({ valid = true } = {}) {
    const callback = new URL(await readFile(mailCallback, "utf8"));
    const local = new URL(callback.pathname + callback.search, api.address);
    local.searchParams.set("status", "success");
    local.searchParams.set("connected_account_id", valid ? `gaia-mail-${owner.id}` : "unrelated-account");
    const result = await fetch(local);
    await result.body.cancel();
    return result.status;
  }
  if (seedMailbox) {
    const link = await client.connectToolkit("gmail");
    assert.equal(await approveFixtureConnection(), 200);
    ({ connectionId } = await client.connectionLinkStatus(link.id));
  }
  for (const [name] of tasks) {
    const bot = await client.createBot(name, "Complete the scenario using the provided tools.");
    if (["Code exercise", "Mail and invoices"].includes(name)) await client.setBotTool(bot.id, "save_text_artifact", true);
    if (name.startsWith("Web ")) await client.setBotTool(bot.id, "web_search", true);
    if (connectionId && name.startsWith("Mail")) await client.grantConnection(connectionId, { botId: bot.id, tool: emailTool });
  }
  chat = createChatApp({ baseUrl: api.address, credential, accessKey });
  const address = await chat.listen({ host: "127.0.0.1", port: 0 });
  return { address, accessKey, directory, reference, client, approveFixtureConnection, mailCalls };
}
