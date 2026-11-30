import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { pdfWithText } from "./support/attachment-reader.mjs";
import { modelReply } from "./support/openai.mjs";
import { rgbPng } from "./support/png.mjs";
import { start } from "./support/process.mjs";

function toolPage(content) {
  try {
    return JSON.parse(content);
  } catch {
    return { text: content, next_offset: null };
  }
}

test("the default profile reads authorized documents and reports images to a text-only model", { timeout: 45_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-native-documents-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  await promisify(execFile)(python, ["-c", `
from pathlib import Path
from docx import Document
from openpyxl import Workbook
import sys
folder = Path(sys.argv[1])
doc = Document()
doc.add_heading('Native Word heading', level=1)
doc.add_paragraph('🐬' * 1000 + 'WORD-END')
doc.save(folder / 'word.docx')
book = Workbook()
book.active.title = 'Planning'
book.active.append(['Name', 'Amount'])
book.active.append(['Budget', 147])
book.save(folder / 'book.xlsx')
`, folder]);
  const tools = [];
  const upstream = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    assert(!body.messages.some(({ content }) => Array.isArray(content) && content.some(({ type }) => type === "image_url")));
    const replies = body.messages.filter(({ role }) => role === "tool");
    const request = body.messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    const id = /Read ([a-f0-9-]{36})/.exec(request)?.[1];
    const available = !!body.tools?.some(({ function: fn }) => fn.name === "read_artifact");
    const options = { model: "attachment-fixture", id: randomUUID() };
    const nextOffset = replies.length ? toolPage(replies.at(-1).content).next_offset : 0;
    if (available && id && nextOffset !== null && nextOffset !== undefined) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: id, offset: nextOffset }) } }] }, options);
    }
    tools.push(...replies.map(({ content }) => toolPage(content)));
    return modelReply(res, body, { role: "assistant", content: replies.length ? "Read the attachment." : "No attachment available." }, options);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const token = "hyperbot-native-attachment-owner";
  const workerToken = "hyperbot-native-attachment-worker";
  const worker = await start(t, python, "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "attachment-fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "0",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${upstream.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_PORT: "0",
    HYPERBOT_DB: join(folder, "state.sqlite"), HYPERBOT_PROFILE: "personal",
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(server.address, token);
  const bot = await client.createBot("Reader", "Read the authorized attachment.");
  const pdf = await client.uploadArtifact("source.PDF", new Blob([pdfWithText("PDF-NATIVE-407")]), randomUUID());
  const docx = await client.uploadArtifact("word.docx", new Blob([await readFile(join(folder, "word.docx"))]), randomUUID());
  const xlsx = await client.uploadArtifact("book.xlsx", new Blob([await readFile(join(folder, "book.xlsx"))]), randomUUID());
  const invalid = await client.uploadArtifact("invalid.xlsx", new Blob(["not a workbook"]), randomUUID());
  const read = async (file, artifactIds = [file.id]) => {
    const run = await client.createRun(bot.id, `Read ${file.id}`, randomUUID(), { artifactIds });
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(13_000));
    assert.equal(result.state, "succeeded", `${server.diagnostics()}\n${worker.diagnostics()}`);
    return result.output;
  };
  assert.equal(await read(pdf, []), "No attachment available.");
  assert.deepEqual(tools, []);
  await read(pdf, [docx.id]);
  assert.deepEqual(tools.splice(0), [{ text: "The tool could not complete.", next_offset: null }]);
  await read(pdf);
  assert.deepEqual(tools.splice(0), [{ text: "PDF-NATIVE-407", next_offset: null }]);
  await read(docx);
  const [first, second] = tools.splice(0);
  assert.equal(first.next_offset, 1000);
  assert.match(first.text, /Native Word heading/);
  assert.equal(second.next_offset, null);
  assert.match(second.text, /WORD-END$/);
  assert.equal([...first.text].length, 1000);
  await read(xlsx);
  assert.deepEqual(tools.splice(0), [{ text: "Sheet: Planning\nName: Budget, Amount: 147", next_offset: null }]);
  await read(invalid);
  assert.match(tools.shift().text, /Unable to extract text/);
  const png = await client.uploadArtifact("sample.png", new Blob([rgbPng(1, 1, Buffer.from([255, 0, 0]))]), randomUUID());
  await read(png);
  assert.match(tools.shift().text, /select a model that supports images/);
});
