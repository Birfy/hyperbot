import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../packages/persistence/dist/store.js";
import { BotMemorySearch } from "../packages/execution/dist/memory-search.js";
import { recallMemories, semanticHits } from "../packages/memory/dist/index.js";
import { cosineSearch, semanticMemoryPlugin } from "../packages/memory-semantic/dist/index.js";
import { skillCatalogPlugin } from "../packages/skills/dist/index.js";
import { filesystemSkillsPlugin } from "../packages/skills-filesystem/dist/index.js";

const scope = { botId: "bot", userId: "owner", conversationId: "private", runId: "run", appId: null,
  groupId: null, signal: new AbortController().signal };

test("1,000 skills expose bounded metadata, lazy resources, explicit invocation and revision guards", async t => {
  const directory = mkdtempSync(join(tmpdir(), "hb-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  function write(name, text, flags = "") {
    mkdirSync(join(directory, name), { recursive: true });
    writeFileSync(join(directory, name, "SKILL.md"), `---\nname: ${name}\ndescription: Report ${name}\n${flags}---\n${text}`);
  }
  for (let i = 0; i < 1000; i++) write("report-" + i, "Private body " + i);
  write("manual", "Explicit only", "disable-model-invocation: true\n");
  write("bad", "");
  writeFileSync(join(directory, "bad", "SKILL.md"), "malformed");
  symlinkSync(join(directory, "report-1"), join(directory, "link"));
  mkdirSync(join(directory, "report-987", "references"));
  writeFileSync(join(directory, "report-987", "references", "note.txt"), "Resource");
  for (let index = 0; index < 11; index++) {
    writeFileSync(join(directory, "report-987", "references", `part-${index}.txt`), "Extra resource");
  }
  const grants = [{ botId: "bot", userId: "owner" }];
  let source, catalog;
  filesystemSkillsPlugin([{ directory, grants }]).activate({ contribute: (_, value) => { source = value; } });
  let loads = 0;
  skillCatalogPlugin([source]).activate({
    require: () => ({ async loadSkill(_, content, signal, resources) { loads++; return { content, resources }; } }),
    contribute: (_, value) => { catalog = value; },
  });
  assert.deepEqual(catalog.definitions({ ...scope, userId: "other" }), []);
  const [read, search] = catalog.definitions(scope);
  assert(JSON.stringify(read).length < 1024);
  const hits = await catalog.execute(search, { query: "report-987" }, scope);
  assert.equal(JSON.parse(hits.content)[0].name, "report-987");
  assert.equal(loads, 0);
  assert.match((await catalog.execute(read, { name: "report-987" }, scope)).content, /Private body 987/);
  assert.equal(loads, 1);
  assert.equal((await catalog.execute(read, { name: "report-987", path: "references/note.txt" }, scope)).content, "Resource");
  await assert.rejects(catalog.execute(read, { name: "report-987", path: "../secret" }, scope));
  await assert.rejects(catalog.execute(read, { name: "manual" }, scope));
  const explicit = { ...scope, explicitSkill: "manual" };
  assert.match((await catalog.execute(catalog.definitions(explicit)[0], { name: "manual" }, explicit)).content, /Explicit only/);
  write("report-987", "Changed");
  await assert.rejects(catalog.execute(read, { name: "report-987" }, scope), /revision/);
  const [changed] = catalog.definitions(scope);
  assert.match((await catalog.execute(changed, { name: "report-987" }, scope)).content, /Changed/);
  writeFileSync(join(directory, "report-987", "references", "overflow.txt"), "Extra resource");
  assert.equal(source(scope).find(({ name }) => name === "report-987").resources.length, 12);
  const [bounded] = catalog.definitions(scope);
  grants.length = 0;
  await assert.rejects(catalog.execute(bounded, { name: "report-987" }, scope));
});

test("indexed and semantic recall recover old notes without leaking stale or private versions", async t => {
  const db = new Store(":memory:");
  t.after(() => db.close());
  const bot = db.createBot("Writer", "Write");
  const other = db.createBot("Peer", "Write");
  const context = { ...scope, botId: bot.id };
  const secret = db.addMemory(other.id, "Foreign");
  const note = db.addMemory(bot.id, "我不吃花生，订餐请避开花生制品。", { tags: ["ＣＯＢＡＬＴ"] });
  for (let i = 0; i < 1000; i++) db.addMemory(bot.id, "无关记录 " + i);
  assert(db.recallCandidates(bot.id, "订餐记得避开花生", 100).some(m => m.id === note.id));
  assert.deepEqual(db.searchMemories(bot.id, "cobalt").map(m => m.id), [note.id]);
  let retriever;
  const query = "我有什么饮食禁忌";
  const vectors = [note, secret].map(({ id, version }) => ({ id, version, vector: [1, 0] }));
  let embeddings = 0;
  semanticMemoryPlugin(cosineSearch(async () => { embeddings++; return [1, 0]; }, () => vectors)).activate({
    require: () => ({ rankMemory: async () => [] }), provide: (_, value) => { retriever = value; },
  });
  const semantic = await semanticHits(retriever, db, context, query, undefined, scope.signal);
  assert.deepEqual(semantic.map(m => m.id), [note.id]);
  const notes = await recallMemories(retriever, query, db.recallCandidates(bot.id, query, 100), scope.signal, semantic);
  assert.equal(notes.get(note.text), note.id);
  const store = { ownsBot: () => true, isTeamDraft: () => false, toolScope: () => context };
  const search = new BotMemorySearch(store, db, retriever);
  const [lookup, detail] = search.definitions(context);
  const find = async query => JSON.parse((await search.execute(lookup, { query }, context)).content).matches;
  assert.equal((await find(query))[0].id, note.id);
  assert.equal(embeddings, 1, "same-turn automatic and explicit searches reuse revision references");
  assert.equal(JSON.parse((await search.execute(detail, { id: note.id }, context)).content).revisions[0].version, 1);
  context.groupId = "group";
  assert.deepEqual(await find(query), []);
  await assert.rejects(search.execute(detail, { id: note.id }, context));
  context.groupId = null;
  db.updateMemory(bot.id, note.id, { text: "只需避开芝麻", tags: [], expectedVersion: 1 });
  assert.deepEqual(await find(query), []);
  assert.equal(db.searchMemories(bot.id, "花生").length, 0);
  retriever.semanticCandidates = async () => { throw new Error("offline"); };
  assert.equal((await find("芝麻"))[0].id, note.id);
  db.deleteMemory(bot.id, note.id);
  assert.equal(db.searchMemories(bot.id, "芝麻").length, 0);
});

test("an interrupted SQLite index backfill resumes at its committed cursor", t => {
  const root = mkdtempSync(join(tmpdir(), "hb-rebuild-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "store.sqlite");
  const db = new Store(file);
  const bot = db.createBot("Archive", "Keep notes.");
  db.addMemory(bot.id, "始终保留");
  for (let i = 0; i < 260; i++) db.addMemory(bot.id, "普通记录 " + i);
  const last = db.addMemory(bot.id, "需要重建");
  db.close();
  const raw = new DatabaseSync(file);
  raw.exec("DELETE FROM memory_fts WHERE rowid > 1; INSERT INTO memory_index_progress VALUES(1);");
  raw.close();
  const reopened = new Store(file);
  t.after(() => reopened.close());
  assert.equal(reopened.searchMemories(bot.id, "始终保留").length, 1);
  assert.equal(reopened.searchMemories(bot.id, "需要重建")[0].id, last.id);
});
