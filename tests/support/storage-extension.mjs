import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

function replaceFile(path, value) {
  const pending = `${path}.${randomUUID()}`;
  try {
    writeFileSync(pending, value, { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } finally {
    rmSync(pending, { force: true });
  }
}

function view({ deletedAt, revisions, ...entry }) {
  return structuredClone({ ...entry, createdAt: revisions[0].at, createdFrom: revisions[0].source,
    updatedAt: revisions.at(-1).at, updatedFrom: revisions.at(-1).source });
}

function recorded(entry, operation, source) {
  const version = (entry.version ?? 0) + 1;
  return { ...entry, version, revisions: [...(entry.revisions ?? []), { version, operation, source, at: new Date().toISOString() }] };
}

const manual = { kind: "manual", userId: null, runId: null, actionId: null };

function memoryAdapter(directory) {
  const file = join(directory, "records.json");
  let entries = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const persist = (next) => { replaceFile(file, JSON.stringify(next)); entries = next; };
  const active = (botId) => entries.filter((entry) => entry.botId === botId && !entry.deletedAt);
  const find = (botId, id) => active(botId).find((entry) => entry.id === id);
  const replace = (entry) => persist(entries.map((item) => item.id === entry.id ? entry : item));
  return {
    listMemories(botId, limit = 500, visibility) {
      return active(botId).filter((entry) => !visibility || entry.visibility === visibility)
        .reverse().sort((a, b) => Number(b.pinned) - Number(a.pinned)).slice(0, limit).map(view);
    },
    findMemories(botId, exactTextOrId) {
      const entry = find(botId, exactTextOrId);
      return entry ? [view(entry)] : active(botId).filter(({ text }) => text === exactTextOrId).slice(0, 2).map(view);
    },
    addMemory(botId, text, settings = {}, source = manual) {
      const entry = recorded({ id: randomUUID(), botId, text, tags: settings.tags ?? [], visibility: settings.visibility ?? "private",
        pinned: settings.pinned ?? false, deletedAt: null }, "created", source);
      persist([...entries, entry]);
      return view(entry);
    },
    updateMemory(botId, id, { expectedVersion, ...edit }, source = manual) {
      const entry = find(botId, id);
      if (!entry) return undefined;
      if (expectedVersion !== undefined && expectedVersion !== entry.version) return "conflict";
      if (Object.keys(edit).every((key) => isDeepStrictEqual(edit[key], entry[key]))) return view(entry);
      const updated = recorded({ ...entry, ...edit }, "updated", source);
      replace(updated);
      return view(updated);
    },
    deleteMemory(botId, id, source = manual) {
      const entry = find(botId, id);
      if (!entry) return false;
      replace(recorded({ ...entry, text: "", tags: [], visibility: "private", pinned: false,
        deletedAt: new Date().toISOString() }, "deleted", source));
      return true;
    },
    memoryHistory(botId, id) {
      return structuredClone(entries.find((entry) => entry.id === id && entry.botId === botId)?.revisions ?? []);
    },
    exportState() { return structuredClone(entries); },
    importState(records) {
      if (isDeepStrictEqual(entries, records)) return;
      if (entries.length) throw new Error("Conflicting memory import");
      persist(structuredClone(records));
    },
  };
}

function artifactAdapter(directory) {
  const root = join(directory, "encoded-files");
  mkdirSync(root, { recursive: true });
  const path = (id) => join(root, `${id}.b64`);
  const read = (id) => Buffer.from(readFileSync(path(id), "utf8"), "base64");
  const put = (id, bytes) => replaceFile(path(id), Buffer.from(bytes).toString("base64"));
  return {
    read, put,
    importArtifact(id, bytes) {
      if (existsSync(path(id))) {
        if (!read(id).equals(Buffer.from(bytes))) throw new Error("Conflicting artifact import");
        return;
      }
      put(id, bytes);
      if (process.env.HYPERBOT_TEST_STOP_IMPORT === "1") throw new Error("Injected failure after artifact import");
    },
  };
}

const memory = { id: "memory-storage-adapter" };
const artifacts = { id: "artifact-storage-adapter" };
const plugins = [];
if (process.env.HYPERBOT_TEST_STORAGE_MODE !== "artifacts") plugins.push({
  id: "fixture-memory-store", version: "1", provides: [memory], activate(host) {
    host.provide(memory, { id: "json-memory", version: process.env.HYPERBOT_TEST_STORAGE_VERSION ?? "1", open: memoryAdapter });
  },
});
if (process.env.HYPERBOT_TEST_STORAGE_MODE !== "memory") plugins.push({
  id: "fixture-artifact-store", version: "1", provides: [artifacts], activate(host) {
    host.provide(artifacts, { id: "encoded-artifacts", version: "1", open: artifactAdapter });
  },
});
export default { apiVersion: 1, id: "portable-storage-fixture", version: "1", plugins };
