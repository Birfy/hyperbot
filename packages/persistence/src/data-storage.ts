import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { storageServices, type PortableArtifactStore, type PortableMemoryStore, type StorageAdapter } from "@hyperbot/core";
import type { PluginContext } from "@hyperbot/runtime";
import { Sqlite } from "./database.js";

const slots = ["memoryStore", "artifactStore"] as const;
type Slot = typeof slots[number];
type Binding = { slot: Slot; id: string; version: string };
export interface StorageSelection {
  memoryStore?: StorageAdapter<PortableMemoryStore>;
  artifactStore?: StorageAdapter<PortableArtifactStore>;
}

export function storageSelection(host: Pick<PluginContext, "get">): StorageSelection {
  return { memoryStore: host.get(storageServices.memoryAdapter), artifactStore: host.get(storageServices.artifactAdapter) };
}

export interface OpenStorage {
  memories?: PortableMemoryStore;
  artifacts?: PortableArtifactStore;
  close(): void;
}

export function configuredStorage(selection?: StorageSelection): Binding[] {
  return slots.flatMap((slot) => {
    const descriptor = selection?.[slot];
    if (!descriptor) return [];
    if (typeof descriptor.open !== "function" || ![descriptor.id, descriptor.version].every(
      (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value))) {
      throw new Error(`Storage adapter ${slot} requires a stable ID, version and open method`);
    }
    return [{ slot, id: descriptor.id, version: descriptor.version }];
  });
}

export function storedStorage(db: DatabaseSync): Binding[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'storage_bindings' AND type = 'table'").get()) return [];
  const rows = db.prepare("SELECT slot, id, version FROM storage_bindings").all() as Binding[];
  return slots.flatMap((slot) => rows.filter((row) => row.slot === slot).map((row) => ({ ...row })));
}

export function assertStorage(db: DatabaseSync, expected: Binding[], allowEmptyNative = false) {
  const current = storedStorage(db);
  for (const slot of slots) {
    const before = current.find((binding) => binding.slot === slot);
    const after = expected.find((binding) => binding.slot === slot);
    if (isDeepStrictEqual(before, after)) continue;
    const table = slot === "memoryStore" ? "memories" : "artifacts";
    if (allowEmptyNative && !before && !db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) continue;
    throw new Error(`Hyperbot ${slot} does not match the database. Use the matching extension or restore a portable backup into a new data directory.`);
  }
}

export function bindStorage(db: Sqlite, settings: Binding[], externalMemory = false) {
  db.transaction(() => {
    if (externalMemory) db.exec("DELETE FROM memory_revisions; DELETE FROM memories;");
    db.exec("DELETE FROM storage_bindings");
    const bind = db.prepare("INSERT INTO storage_bindings VALUES (?, ?, ?)");
    for (const { slot, id, version } of settings) bind.run(slot, id, version);
  });
}

function openAdapter<T extends { close?(): void }>(directory: string, adapter: StorageAdapter<T> | undefined,
                                                  methods: readonly (keyof T)[]): T | undefined {
  if (!adapter) return;
  const storage = adapter.open(directory);
  if (!storage || methods.some((name) => typeof storage[name] !== "function")
    || (storage.close !== undefined && typeof storage.close !== "function")) {
    throw new Error(`Storage adapter ${adapter.id} did not return its required interface`);
  }
  return storage;
}

export function openStorage(directory: string, selection?: StorageSelection): OpenStorage {
  const memories = openAdapter(directory, selection?.memoryStore, ["listMemories", "addMemory", "updateMemory",
    "deleteMemory", "findMemories", "memoryHistory", "exportState", "importState"]);
  try {
    for (const method of ["recallCandidates", "iterateMemories", "searchMemories", "memoryRevision"] as const) {
      if (memories?.[method] !== undefined && typeof memories[method] !== "function") {
        throw new Error(`Memory storage adapter ${method} must be a function`);
      }
    }
    const artifacts = openAdapter(directory, selection?.artifactStore, ["put", "read", "importArtifact"]);
    return { memories, artifacts, close() {
      try { artifacts?.close?.(); } finally { memories?.close?.(); }
    } };
  } catch (error) {
    memories?.close?.();
    throw error;
  }
}

export function openServerStorage(path: string, selection?: StorageSelection, memoryEnabled = true): OpenStorage {
  const active = memoryEnabled ? selection : { artifactStore: selection?.artifactStore };
  const expected = configuredStorage(active);
  if (path === ":memory:") {
    if (expected.length) throw new Error("Persistent storage adapters require a Hyperbot data directory");
    return openStorage("", undefined);
  }
  const db = new Sqlite(path, { enableForeignKeyConstraints: true });
  try {
    const current = storedStorage(db);
    const inactiveMemory = !memoryEnabled && current.find(({ slot }) => slot === "memoryStore");
    if (inactiveMemory) expected.unshift(inactiveMemory);
    assertStorage(db, expected, true);
    const storage = openStorage(dirname(path), active);
    if (!isDeepStrictEqual(current, expected)) {
      try {
        if (!current.some(({ slot }) => slot === "memoryStore") && storage.memories?.exportState().length) {
          throw new Error("A new memory storage binding requires an empty adapter. Import existing state through backup restore.");
        }
        bindStorage(db, expected);
      }
      catch (error) { storage.close(); throw error; }
    }
    return storage;
  } finally { db.close(); }
}
