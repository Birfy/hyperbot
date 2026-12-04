import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { createChatApp } from "../dist/server.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { pdfWithText } from "../../../tests/support/attachment-reader.mjs";
import { modelReply } from "../../../tests/support/openai.mjs";
import { rgbPng } from "../../../tests/support/png.mjs";
import { start } from "../../../tests/support/process.mjs";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { gaiaCases } from "./gaia-100-cases.mjs";

export const palette = { red: [255, 0, 0], blue: [0, 0, 255], green: [0, 185, 0],
  yellow: [255, 229, 0], purple: [157, 0, 181], orange: [255, 128, 0] };
const mailTool = "GMAIL_FETCH_EMAILS";
const sender = "ops@example.org";
const jsonHeaders = { "content-type": "application/json" };

export function imageFile(entry) {
  const width = 160;
  const height = 80;
  const row = Buffer.from(Array.from({ length: width }, (_, x) => palette[x < width / 2 ? entry.left : entry.right]).flat());
  return rgbPng(width, height, Buffer.concat(Array.from({ length: height }, () => row)));
}

function pixelNames(image) {
  const png = Buffer.from(image.split(",")[1], "base64");
  const width = png.readUInt32BE(16);
  const data = [];
  for (let pos = 8; pos < png.length;) {
    const length = png.readUInt32BE(pos);
    if (png.toString("ascii", pos + 4, pos + 8) === "IDAT") data.push(png.subarray(pos + 8, pos + 8 + length));
    pos += length + 12;
  }
  const row = inflateSync(Buffer.concat(data));
  return [1, 1 + Math.floor(width / 2) * 3].map((index) =>
    Object.keys(palette).find((name) => row.subarray(index, index + 3).equals(Buffer.from(palette[name]))));
}

export async function makeAttachment(entry, directory) {
  if (!entry.file) return;
  let buffer;
  if (entry.kind === "image") buffer = imageFile(entry);
  else if (entry.file.endsWith(".pdf")) buffer = pdfWithText(entry.content);
  else if (/\.(docx|xlsx)$/.test(entry.file)) {
    const filepath = join(directory, entry.id + "-" + entry.file);
    await promisify(execFile)(process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", ["-c", `
import sys
p, text = sys.argv[1:]
if p.endswith(".docx"):
    from docx import Document
    d = Document()
    d.add_paragraph(text)
else:
    from openpyxl import Workbook
    d = Workbook()
    d.active.append([text])
d.save(p)
`, filepath, entry.content]);
    buffer = await readFile(filepath);
  } else buffer = Buffer.from(entry.content);
  const mimeType = entry.kind === "image" ? "image/png" : entry.kind === "document" ? "application/octet-stream" : "text/plain";
  return { name: entry.file, mimeType, buffer };
}

function conversationInput(messages) {
  for (const { role, content } of messages.toReversed()) {
    if (role !== "user" || typeof content !== "string") continue;
    let context;
    try { context = JSON.parse(content); } catch { context = { current_request: content }; }
    const match = /^\[(HB-\d{3})\]/.exec(context?.current_request ?? "");
    if (match) return { entry: gaiaCases.find(({ id }) => id === match[1]), context, prompt: context.current_request };
  }
  return {};
}

function calculateText(file, text) {
  const rows = text.split("\n").slice(1);
  const counts = rows.map(row => Number(row.split(",")[1]));
  const findValue = (pattern) => pattern.exec(text)?.[1];
  switch (file) {
    case "orders.csv": return rows[counts.indexOf(Math.max(...counts))].split(",")[0];
    case "costs.csv": return String(counts.reduce((total, count) => total + count, 0));
    case "kits.csv": return String(Math.max(...counts) - Math.min(...counts));
    case "crew.json": return JSON.parse(text).leads[1];
    case "hardware.json": return String(JSON.parse(text).hardware.storage.limit);
    case "routing.txt": return findValue(/DESTINATION=(\w+)/);
    case "notes.md": return findValue(/Final reference: (\S+)/);
    case "handover.txt": return findValue(/Due: (\S+)/);
    case "samples.csv": return rows.find(row => row.endsWith(",false")).split(",")[0];
    case "ledger.json": return String(JSON.parse(text).payments.filter(p => p.status === "paid").reduce((s, p) => s + p.amount, 0));
    default: throw Error("Unknown text fixture");
  }
}

function replyToModel(body, reviewerId) {
  const messages = body.messages;
  const system = messages.find(({ role }) => role === "system")?.content ?? "";
  const answer = content => ({ role: "assistant", content });
  if (system.startsWith("Write a brief opening line")) return answer("");
  if (messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
    return answer(JSON.stringify({ decision: "respond", effort: "quick", reason: "User requested a contribution" }));
  }
  const { entry, context, prompt } = conversationInput(messages);
  if (!entry) throw Error("Prompt is missing a scenario ID");
  const calls = messages.filter(m => m.role === "tool" && m.tool_call_id?.startsWith(entry.id + "-"));
  const call = (name, args) => {
    assert(body.tools?.some(({ function: fn }) => fn.name === name), `${entry.id}: tool ${name} unavailable`);
    return { role: "assistant", content: null, tool_calls: [{ id: `${entry.id}-${calls.length}`, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] };
  };
  const last = calls.at(-1)?.content ?? "";
  const attachment = () => call("read_artifact", { artifact_id: context.input_artifacts[0].id });
  const mail = () => call(mailTool, { query: `from:${sender} subject:"${entry.name} order confirmed"`, max_results: 5 });
  switch (entry.kind) {
    case "read":
    case "document": {
      if (!calls.length) return attachment();
      const { text } = JSON.parse(last);
      return answer(entry.kind === "read" ? calculateText(entry.file, text) : /[A-Z]+-\d+/.exec(text)?.[0]);
    }
    case "image": {
      if (!calls.length) return attachment();
      const image = messages.flatMap(m => Array.isArray(m.content) ? m.content : []).find(p => p.image_url?.url)?.image_url.url;
      assert(image, "The Worker did not send image pixels");
      const names = pixelNames(image);
      return answer(entry.side === "both" ? names.join(" ") : names[entry.side === "left" ? 0 : 1]);
    }
    case "web": {
      if (!calls.length) return call("web_search", { queries: [`${entry.id} ${entry.prompt}`.slice(0, 128)] });
      const { untrustedSources } = JSON.parse(last);
      const source = untrustedSources.find(({ url }) => url === entry.url);
      return answer(source ? `${source.snippet}\n${source.url}` : "No verified source");
    }
    case "mail":
    case "join": {
      if (!calls.length) return mail();
      const confirmed = JSON.parse(calls[0].content).messages.find(m => m.from === sender && m.subject.endsWith("order confirmed"));
      const reference = /SHIP-[A-Z0-9]+/.exec(confirmed.body)[0];
      if (entry.kind === "mail") return answer(reference);
      if (calls.length === 1) return attachment();
      const quantity = Number(/approved quantity: (\d+)/i.exec(confirmed.body)[1]);
      const { text } = JSON.parse(last);
      const price = Number(/GBP (\d+\.\d{2})/.exec(text)[1]);
      return answer(`${reference} | GBP ${(quantity * price).toFixed(2)}`);
    }
    case "code":
    case "decline":
      if (!calls.length) return call("save_text_artifact", { name: entry.outputFile,
        text: entry.code ?? entry.content, format: entry.outputFile.endsWith(".md") ? "markdown" : "text" });
      if (entry.kind === "decline") {
        assert.match(last, /declined this tool call/i);
        return answer("File was declined.");
      }
      assert.match(last, /approved saving this file\./i);
      assert.match(last, /Artifact ID: [a-f0-9-]+/i);
      return answer("Saved solution.js.");
    case "ask": {
      if (!calls.length) return call("ask_user", { question: entry.question, options: entry.options });
      const option = entry.options.find(item => last.includes(item));
      const update = entry.steer && messages.some(m => typeof m.content === "string" && m.content.includes(entry.steer));
      return answer(`Selected: ${option}${update ? " | " + entry.steer : ""}`);
    }
    case "memory":
      if (!calls.length) return call("propose_bot_memory", { text: entry.memory });
      assert.match(last, /approved private Bot memory was saved/);
      return answer("Preference saved.");
    case "handoff":
      if (prompt.includes("Review only the posted draft") || system.includes("Reviewer bot")) {
        assert(context.handoff?.output?.includes(entry.draft), "Reviewer did not receive the original work");
        return answer(entry.review);
      }
      return call("delegate", { bot_id: reviewerId, instruction: `[${entry.id}] Review only the posted draft.`,
        summary: entry.draft, public_reply: entry.draft, artifact_ids: [] });
    case "schedule":
      if (!calls.length) return call("schedule_follow_up", { name: entry.label, instruction: entry.instruction,
        startAtLocal: new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10) + "T12:00", timeZone: "UTC", cadence: "once" });
      assert.match(last, /schedul/i);
      return answer("Follow-up scheduled.");
    case "desktop":
      if (!calls.length) return call("computer_request_takeover", { reason: entry.label });
      assert.match(last, /user handed the computer back/i);
      return answer("Computer returned to the Bot.");
    default:
      return answer(entry.expected);
  }
}

export function acceptanceModel(env = process.env) {
  const mode = env.HYPERBOT_GAIA_MODEL_MODE || "fixture";
  assert(["fixture", "live"].includes(mode), "Set HYPERBOT_GAIA_MODEL_MODE to fixture or live");
  if (mode === "fixture") return { mode, name: "gaia100" };
  const name = env.HYPERBOT_GAIA_MODEL?.trim() || "deepseek-flash";
  const url = URL.parse(env.HYPERBOT_GAIA_MODEL_URL?.trim() || "https://api.deepseek.com");
  assert(url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
    "Use an HTTPS inference base URL without embedded credentials, query or fragment");
  const official = url.origin === "https://api.deepseek.com" && /^\/(?:v1\/?)?$/.test(url.pathname);
  const key = (official ? env.DEEPSEEK_API_KEY?.trim() : undefined) || env.HYPERBOT_GAIA_MODEL_KEY?.trim();
  assert(key, official ? "Set DEEPSEEK_API_KEY for the official DeepSeek API" : "Set HYPERBOT_GAIA_MODEL_KEY for the configured live browser model");
  return { mode, name, url, key };
}

export async function startAcceptance(t, { realDesktop, model }) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-gaia100-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "state.sqlite");
  const store = new Store(path);
  const operator = store.createBot("Operator", "Operator bot. Use the authorized tools for the current task.");
  const reviewer = store.createBot("Reviewer", "Reviewer bot. Comment on the submitted draft.");
  store.close();
  const accessKey = "gaia-100-local-fixture";
  const upstream = createServer(async (request, response) => {
    if (request.method !== "POST" || (request.url !== "/v1/tools/search"
      && !(request.url === "/v1/chat/completions" && model.mode === "fixture"))) {
      response.writeHead(404).end();
      return;
    }
    try {
      const bytes = Buffer.concat(await Array.fromAsync(request));
      if (!bytes.length) {
        response.writeHead(400).end();
        return;
      }
      const body = JSON.parse(bytes);
      if (request.url === "/v1/tools/search") {
        const entry = gaiaCases.find(item => item.kind === "web" && body.query.toUpperCase().includes(item.id));
        const results = entry?.url ? [{ title: "Fixture official documentation", url: entry.url, snippet: entry.answer }] : [];
        response.writeHead(200, jsonHeaders).end(JSON.stringify({ results }));
      } else modelReply(response, body, replyToModel(body, reviewer.id), { id: randomUUID(), model: "gaia100" });
    } catch (error) {
      t.diagnostic(error.message);
      response.writeHead(500).end();
    }
  });
  const connected = once(upstream, "listening");
  upstream.listen(0, "127.0.0.1");
  await connected;
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const address = `http://127.0.0.1:${upstream.address().port}`;
  const callbackPath = join(directory, "callback");
  const extension = join(directory, "gaia-profile.mjs");
  const mailCases = gaiaCases.filter(e => e.kind === "mail").map(({ name, reference, quantity }) => ({ name, reference, quantity }));
  await writeFile(extension, `
import { writeFile } from "node:fs/promises";
import { platformServices } from ${JSON.stringify(new URL("../../../packages/core/dist/index.js", import.meta.url).href)};
import { deepSeekSearchPlugin, webSearchToolPlugin } from ${JSON.stringify(new URL("../../../packages/web-search/dist/index.js", import.meta.url).href)};
import { conversationSchedulesPlugin } from ${JSON.stringify(new URL("../../../packages/automation/dist/index.js", import.meta.url).href)};
const orders = ${JSON.stringify(mailCases)};
export default { apiVersion: 1, id: "gaia100", version: "1", plugins: [
  deepSeekSearchPlugin({ baseURL: ${JSON.stringify(address)}, apiKey: () => "fixture" }), webSearchToolPlugin(),
  conversationSchedulesPlugin({ botIds: [${JSON.stringify(operator.id)}] }),
  { id: "gaia-mail", version: "1", provides: [platformServices.connectorTransport], activate(host) {
    host.provide(platformServices.connectorTransport, {
      async link(userId, config, callback) {
        await writeFile(${JSON.stringify(callbackPath)}, callback);
        return { remoteId: "gaia-" + userId, url: "https://example.test/consent" };
      },
      async isActive({ userId, remoteId }) { return remoteId === "gaia-" + userId; },
      async loadTool() { return { toolkit: "gmail", description: "Read matching mail from the test inbox.",
        parameters: {type:"object",required:["query"],properties:{query:{type:"string"},max_results:{type:"integer"}}} }; },
      async execute(_account, _slug, input, signal, authorized) {
        signal.throwIfAborted();
        if (!authorized()) throw Error("Mail account not authorized");
        const query = input.query.toLowerCase();
        const order = orders.find(item => new RegExp("\\\\b" + item.name.toLowerCase() + "\\\\b").test(query));
        return { messages: order ? [
          { from: "promotions@example.org", subject: order.name + " offer", body: "Promo SHIP-OLD." },
          { from: "ops@example.org", subject: order.name + " order pending", body: "Tentative SHIP-HOLD." },
          { from: "ops@example.org", subject: order.name + " order confirmed", body: "Shipment reference " + order.reference + ". Approved quantity: " + order.quantity + "." }
        ] : [] };
      }
    });
  }},
] };`);
  const profile = await writeProfile(directory, [extension], realDesktop ? [] : ["desktop-cua"]);
  const workerToken = randomUUID();
  const apiToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: model.name,
    HYPERBOT_MODEL_URL: model.url?.href ?? address + "/v1", HYPERBOT_MODEL_KEY: model.key ?? "fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
  }, "Hyperbot worker listening at ");
  const api = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_PROFILE: profile, HYPERBOT_DB: path, HYPERBOT_MAX_ACTIVE_RUNS: "4",
    HYPERBOT_DESKTOP_IMAGE: realDesktop ? (process.env.HYPERBOT_DESKTOP_IMAGE || "hyperbot-desktop:test") : "",
    HYPERBOT_COMPOSIO_API_KEY: "", HYPERBOT_COMPOSIO_TOOLKITS: JSON.stringify({ gmail: { authConfigId: "fixture", tools: { [mailTool]: "read" } } }),
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(api.address, apiToken);
  for (const tool of ["ask_user", "web_search", "save_text_artifact", "propose_bot_memory", ...(realDesktop ? ["computer_request_takeover"] : [])]) {
    await client.setBotTool(operator.id, tool, true);
  }
  if (realDesktop) await client.wakeComputer(operator.id);
  const link = await client.connectToolkit("gmail");
  const callback = new URL(new URL(await readFile(callbackPath, "utf8")).search, api.address + "/v1/connections/callback");
  callback.searchParams.set("status", "success");
  callback.searchParams.set("connected_account_id", "gaia-local-owner");
  const approved = await fetch(callback);
  assert.equal(approved.status, 200);
  await approved.body.cancel();
  const { connectionId } = await client.connectionLinkStatus(link.id);
  await client.grantConnection(connectionId, { botId: operator.id, tool: mailTool });
  const groups = new Map();
  for (const entry of gaiaCases.filter(item => item.kind === "handoff")) {
    const group = await client.createGroup(entry.id + " review room");
    for (const bot of [operator, reviewer]) await client.addGroupMember(group.id, "bot", bot.id);
    groups.set(entry.id, group);
  }
  const app = createChatApp({ baseUrl: api.address, credential: apiToken, accessKey });
  t.after(() => app.close());
  return { directory, client, operator, groups, accessKey, address: await app.listen({ host: "127.0.0.1", port: 0 }) };
}
