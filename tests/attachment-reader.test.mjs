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
import { WorkerRuntime } from "../packages/agent-core/dist/index.js";
import { Store } from "../packages/persistence/dist/index.js";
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

test("private follow-ups can read the prior Bot attachment without attaching it again", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const bot = store.createBot("Reader", "Read the task's files.");
  const conversation = store.createConversation(bot.id, "local-owner");
  const source = store.enqueue(bot.id, conversation.id, "Save the paper.", randomUUID()).run;
  assert.equal(store.claim().id, source.id);
  const id = randomUUID();
  store.tools.registerArtifact({
    id, runId: source.id, groupId: null, name: "paper.pdf", size: 21_807_038,
    mediaType: "application/octet-stream", published: false, createdAt: new Date().toISOString(),
  });
  store.finish(source.id, "succeeded", "The paper is attached.", null);
  const key = randomUUID();
  const followup = store.enqueue(bot.id, conversation.id, "Summarize it.", key).run;
  assert.deepEqual(store.executionContext(followup.id).inputArtifacts?.map(file => file.id), [id]);
  assert.equal(store.enqueue(bot.id, conversation.id, "Summarize it.", key).created, false);
  const other = store.createConversation(bot.id, "local-owner");
  const unrelated = store.enqueue(bot.id, other.id, "Summarize it.", randomUUID()).run;
  assert.equal(store.executionContext(unrelated.id).inputArtifacts, undefined);
});

test("the default profile reads authorized documents and reports images to a text-only model", { timeout: 115_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-native-documents-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
  await promisify(execFile)(python, ["-c", `
from pathlib import Path
from docx import Document
from openpyxl import Workbook
from openpyxl.styles import PatternFill
from pptx import Presentation
from zipfile import ZipFile
import sys
import wave
folder = Path(sys.argv[1])
doc = Document()
doc.add_heading('Native Word heading', level=1)
doc.add_paragraph('🐬' * 1000 + 'WORD-END')
doc.save(folder / 'word.docx')
book = Workbook()
book.active.title = 'Planning'
book.active.append(['Name', 'Amount'])
book.active.append(['Budget', 147])
book.active['B2'].fill = PatternFill('solid', fgColor='FFFF0000')
book.active['C2'].fill = PatternFill('solid', fgColor='FF00FF00')
book.save(folder / 'book.xlsx')
deck = Presentation()
slide = deck.slides.add_slide(deck.slide_layouts[0])
slide.shapes.title.text = 'Native slide title'
slide.notes_slide.notes_text_frame.text = 'Slide note code PPT-492'
deck.save(folder / 'deck.pptx')
with wave.open(str(folder / 'speech.wav'), 'wb') as audio:
    audio.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
    audio.writeframes(b'\\0' * 1600)
with ZipFile(folder / 'materials.zip', 'w') as archive:
    archive.writestr('folder/report.txt', 'ZIP-MEMBER-931')
    archive.writestr('../outside.txt', 'must never be exposed')
    archive.write(folder / 'deck.pptx', 'folder/deck.pptx')
`, folder]);
  const tools = [];
  let transcriptionCalls = 0;
  const upstream = createServer(async (req, res) => {
    const raw = Buffer.concat(await Array.fromAsync(req));
    if (req.url === "/v1/audio/transcriptions") {
      transcriptionCalls++;
      assert.equal(req.headers.authorization, "Bearer fixture-audio");
      assert.match(req.headers["content-type"], /^multipart\/form-data;/);
      assert.match(raw.toString("utf8"), /whisper-1/);
      assert(raw.includes(Buffer.from("WAVE")));
      if (transcriptionCalls === 1) return res.writeHead(503).end();
      if (transcriptionCalls === 2) await new Promise(resolve => setTimeout(resolve, 26_000));
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ text: "Audio transcription code WAV-137 " + "🐬".repeat(1000) + "ASR-END" }));
    }
    const body = JSON.parse(raw);
    assert(!body.messages.some(({ content }) => Array.isArray(content) && content.some(({ type }) => type === "image_url")));
    const replies = body.messages.filter(({ role }) => role === "tool");
    const request = body.messages.findLast(({ role, content }) => role === "user" && typeof content === "string")?.content ?? "";
    const [, id, member] = /Read ([a-f0-9-]{36})(?: member ([a-zA-Z0-9_./-]+))?/.exec(request) ?? [];
    const available = !!body.tools?.some(({ function: fn }) => fn.name === "read_artifact");
    const options = { model: "attachment-fixture", id: randomUUID() };
    const nextOffset = replies.length ? toolPage(replies.at(-1).content).next_offset : 0;
    if (available && id && nextOffset !== null && nextOffset !== undefined) {
      return modelReply(res, body, { role: "assistant", content: null, tool_calls: [{ id: randomUUID(), type: "function",
        function: { name: "read_artifact", arguments: JSON.stringify({ artifact_id: id, offset: nextOffset, ...(member === undefined ? {} : { member }) }) } }] }, options);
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
    AUDIO_API_KEY: "fixture-audio", AUDIO_TRANSCRIPTION_MODEL: "whisper-1",
    AUDIO_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`,
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${upstream.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  const reader = new WorkerRuntime(new URL(worker.address), workerToken);
  const largePdf = pdfWithText("PDF-LARGE-941", 9 * 1024 * 1024);
  assert.deepEqual(await reader.readAttachment("pdf", largePdf, 0, AbortSignal.timeout(10_000)),
    { text: "PDF-LARGE-941", nextOffset: null });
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
  const deck = await client.uploadArtifact("deck.pptx", new Blob([await readFile(join(folder, "deck.pptx"))]), randomUUID());
  const zip = await client.uploadArtifact("materials.zip", new Blob([await readFile(join(folder, "materials.zip"))]), randomUUID());
  const read = async (file, artifactIds = [file.id], member) => {
    const run = await client.createRun(bot.id, `Read ${file.id}${member ? ` member ${member}` : ""}`, randomUUID(), { artifactIds });
    const result = await client.waitForRun(run.id, undefined, AbortSignal.timeout(file.name.endsWith(".wav") ? 50_000 : 13_000));
    assert.equal(result.state, "succeeded", `${server.diagnostics()}\n${worker.diagnostics()}`);
    return result.output;
  };
  assert.equal(await read(pdf, []), "No attachment available.");
  assert.deepEqual(tools, []);
  await read(pdf, [docx.id]);
  assert.equal(tools.shift().error, "tool_read_failed");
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
  const [workbook] = tools.splice(0);
  assert.match(workbook.text, /Sheet: Planning\nName: Budget, Amount: 147/);
  assert.match(workbook.text, /Solid cell fills in sheet 'Planning':\n#FF0000: B2\n#00FF00: C2$/);
  assert.equal(workbook.next_offset, null);
  await read(deck);
  assert.match(tools.shift().text, /Native slide title[\s\S]*Slide note code PPT-492/);
  await read(zip);
  const index = tools.shift().text;
  assert.match(index, /folder\/report\.txt/);
  assert.doesNotMatch(index, /outside/);
  await read(zip, [zip.id], "folder/report.txt");
  assert.equal(tools.shift().text, "ZIP-MEMBER-931");
  await read(zip, [zip.id], "folder/deck.pptx");
  assert.match(tools.shift().text, /PPT-492/);
  await read(zip, [zip.id], "../outside.txt");
  assert.equal(tools.shift().text, "The selected ZIP member is unavailable.");
  const audio = await client.uploadArtifact("speech.wav", new Blob([await readFile(join(folder, "speech.wav"))]), randomUUID());
  await read(audio);
  const [audioFirst, audioLast] = tools.splice(0);
  assert.match(audioFirst.text, /^Audio transcription code WAV-137/);
  assert.equal(audioFirst.next_offset, 1000);
  assert.match(audioLast.text, /ASR-END$/);
  assert.equal(audioLast.next_offset, null);
  assert.equal(transcriptionCalls, 2);
  await read(audio);
  assert.equal(transcriptionCalls, 3, "A separate run has a separate cache scope");
  tools.splice(0);
  await read(invalid);
  assert.match(tools.shift().text, /Unable to extract text/);
  const png = await client.uploadArtifact("sample.png", new Blob([rgbPng(1, 1, Buffer.from([255, 0, 0]))]), randomUUID());
  await read(png);
  assert.match(tools.shift().text, /select a model that supports images/);
});
