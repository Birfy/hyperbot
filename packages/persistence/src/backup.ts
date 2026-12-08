import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { desktopHomeArchiveFormat, type ArtifactStore, type DesktopArchives, type PortableMemoryStore } from "@hyperbot/core";
import { dataFile, lockDataDirectory, requireRestoredDirectory, restoreMarkerName } from "./data-directory.js";
import { dockerDesktopArchivesId } from "@hyperbot/computer-protocol";
import { assertStorage, bindStorage, configuredStorage, openStorage, storedStorage, type OpenStorage, type StorageSelection } from "./data-storage.js";
import { Sqlite } from "./database.js";
import { SqliteMemories } from "@hyperbot/memory-sqlite";
import { Store } from "./store.js";

const databaseName = "hyperbot.sqlite";
const manifestName = "manifest.json";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const archiveFormat = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

type Entry = { id: string; sha256: string };
type Manifest = { databaseSha256: string; artifacts: Entry[] } & (
  { version: 1; desktops: Entry[] | null; desktopFormat?: never } |
  { version: 2; desktops: Entry[]; desktopFormat: string }
);
type ArtifactEntry = { id: string; size: number; sha256: string | null };
type Contents = { artifacts: ArtifactEntry[]; computers: string[]; customStorage: boolean };
type Restore = { operation: string; backup: string; databasePath: string; storage?: string; desktopArchive?: string; databaseSha256?: string };
type Verified = { manifest: Manifest; manifestSha256: string };
export type BackupSummary = { artifacts: number; desktopProfiles: number | null };

function summarize(manifest: Manifest): BackupSummary {
  return { artifacts: manifest.artifacts.length, desktopProfiles: manifest.desktops?.length ?? null };
}

function contents(path: string): Contents {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name));
    if (!tables.has("bots") || !tables.has("runs") || db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
      throw new Error("The snapshot is not a valid Hyperbot database");
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("The snapshot has invalid database references");
    const artifactQuery = tables.has("artifact_digests")
      ? "SELECT a.id, a.size, d.sha256 FROM artifacts a LEFT JOIN artifact_digests d ON d.artifact_id = a.id ORDER BY a.id"
      : "SELECT id, size, NULL AS sha256 FROM artifacts ORDER BY id";
    const artifacts = tables.has("artifacts") ? db.prepare(artifactQuery).all() as ArtifactEntry[] : [];
    const computers = tables.has("bot_computers")
      ? db.prepare("SELECT id FROM bot_computers ORDER BY id").all().map(({ id }) => id as string) : [];
    if (artifacts.some(({ id, size, sha256 }) => !uuid.test(id) || !Number.isSafeInteger(size) || size < 0
        || (sha256 !== null && !digest.test(sha256)))
      || computers.some((id) => !uuid.test(id))) throw new Error("The snapshot has invalid artifact or computer metadata");
    return { artifacts, computers, customStorage: storedStorage(db).length > 0 };
  } finally { db.close(); }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function hasJournal(path: string): Promise<boolean> {
  return (await Promise.all(["-wal", "-shm", "-journal"].map((suffix) => fileExists(path + suffix)))).some(Boolean);
}

async function fileDigest(path: string, size?: number): Promise<string> {
  const entry = await lstat(path);
  if (!entry.isFile() || (size !== undefined && entry.size !== size)) {
    throw new Error(`Invalid backup file: ${basename(path)}`);
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function markedEntries(value: unknown): value is Entry[] {
  return Array.isArray(value) && value.every((entry: unknown) => record(entry)
    && typeof entry.id === "string" && uuid.test(entry.id)
    && typeof entry.sha256 === "string" && digest.test(entry.sha256))
    && new Set(value.map(({ id }: Entry) => id)).size === value.length;
}

async function checkEntries(root: string, entries: Entry[], suffix = "", sizes?: Map<string, number>): Promise<void> {
  for (const { id, sha256 } of entries) {
    const path = join(root, id + suffix);
    if (await fileDigest(path, sizes?.get(id)) !== sha256) throw new Error(`Backup checksum mismatch: ${basename(path)}`);
  }
}

async function copyArtifacts(source: string, target: string, entries: Entry[]): Promise<void> {
  await mkdir(target, { mode: 0o700 });
  for (const { id } of entries) {
    await copyFile(join(source, id), join(target, id), constants.COPYFILE_EXCL);
  }
}

async function verifiedBackup(directory: string): Promise<Verified> {
  const path = join(directory, manifestName);
  if (!(await lstat(path)).isFile()) throw new Error("Invalid Hyperbot backup manifest");
  const raw = await readFile(path);
  const value: unknown = JSON.parse(raw.toString("utf8"));
  if (!record(value) || typeof value.databaseSha256 !== "string" || !digest.test(value.databaseSha256) || !markedEntries(value.artifacts)
    || (value.desktops !== null && !markedEntries(value.desktops)) || (value.version !== 1 && value.version !== 2)
    || (value.version === 1 ? value.desktopFormat !== undefined : value.desktops === null
      || typeof value.desktopFormat !== "string" || !archiveFormat.test(value.desktopFormat))) {
    throw new Error("Invalid Hyperbot backup manifest");
  }
  const manifest = value as Manifest;
  const db = join(directory, databaseName);
  if (await hasJournal(db)) throw new Error("A backup database must be self-contained without SQLite journals");
  if (await fileDigest(db) !== manifest.databaseSha256) throw new Error("Backup checksum mismatch: database");
  const data = contents(db);
  const sizes = new Map(data.artifacts.map(({ id, size }) => [id, size]));
  const savedDigests = new Map(data.artifacts.map(({ id, sha256 }) => [id, sha256]));
  const computerIds = new Set(data.computers);
  if (data.customStorage || manifest.artifacts.length !== sizes.size || manifest.artifacts.some(({ id }) => !sizes.has(id))
    || manifest.desktops?.some(({ id }) => !computerIds.has(id))) throw new Error("Backup manifest does not match the database");
  for (const { id, sha256 } of manifest.artifacts) {
    const saved = savedDigests.get(id);
    if (saved && saved !== sha256) throw new Error(`Backup artifact checksum differs from the saved version: ${id}`);
  }
  await checkEntries(join(directory, "artifacts"), manifest.artifacts, "", sizes);
  if (manifest.desktops) await checkEntries(join(directory, "desktops"), manifest.desktops, manifest.version === 1 ? ".tar" : ".archive");
  return { manifest, manifestSha256: createHash("sha256").update(raw).digest("hex") };
}

export async function verifyBackup(directory: string): Promise<BackupSummary> {
  return summarize((await verifiedBackup(directory)).manifest);
}

export async function createBackup(database: string, destination: string, desktops?: DesktopArchives,
                                   selection?: StorageSelection): Promise<BackupSummary> {
  const source = dataFile(database);
  const directory = dirname(source);
  const output = resolve(destination);
  const unlock = lockDataDirectory(directory);
  let storage: OpenStorage | undefined;
  try {
    requireRestoredDirectory(directory);
    if (!(await lstat(source)).isFile()) throw new Error("The Hyperbot database must be a regular file");
    await mkdir(output, { mode: 0o700 });
    try {
      const snapshot = join(output, databaseName);
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        assertStorage(db, configuredStorage(selection));
        storage = openStorage(directory, selection);
        await backup(db, snapshot);
      } finally { db.close(); }
      await chmod(snapshot, 0o600);
      const standalone = new Sqlite(snapshot, { enableForeignKeyConstraints: true });
      try {
        if (storage.memories) new SqliteMemories(standalone).importState(storage.memories.exportState());
        if (storage.memories || storage.artifacts) bindStorage(standalone, []);
        standalone.exec("PRAGMA journal_mode = DELETE");
      } finally { standalone.close(); }
      const data = contents(snapshot);
      const profiles = desktops ? await desktops.captureIds(data.computers) : [];
      if (desktops) {
        if (typeof desktops.format !== "string" || !archiveFormat.test(desktops.format)) throw new Error("Invalid desktop archive format");
        const known = new Set(data.computers);
        if (!Array.isArray(profiles) || !Array.from(profiles).every((id) => known.delete(id))) {
          throw new Error("Invalid computer IDs from the desktop archive adapter");
        }
      }
      const common: Pick<Manifest, "databaseSha256" | "artifacts"> = { databaseSha256: await fileDigest(snapshot), artifacts: [] };
      const manifest: Manifest = desktops
        ? { ...common, version: 2, desktops: [], desktopFormat: desktops.format }
        : { ...common, version: 1, desktops: null };
      const artifactOutput = join(output, "artifacts");
      await mkdir(artifactOutput, { mode: 0o700 });
      for (const { id, size, sha256: expected } of data.artifacts) {
        const target = join(artifactOutput, id);
        let sha256: string;
        if (storage.artifacts) {
          const bytes = storage.artifacts.read(id);
          if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) throw new Error(`Invalid artifact bytes: ${id}`);
          sha256 = createHash("sha256").update(bytes).digest("hex");
          await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
        } else {
          const input = join(directory, "artifacts", id);
          const file = await lstat(input);
          if (!file.isFile() || file.size !== size) throw new Error(`Invalid backup file: ${id}`);
          await copyFile(input, target, constants.COPYFILE_EXCL);
          sha256 = await fileDigest(target, size);
        }
        if (expected && expected !== sha256) throw new Error(`Artifact checksum differs from the saved version: ${id}`);
        manifest.artifacts.push({ id, sha256 });
      }
      if (desktops && manifest.desktops) {
        const profileOutput = join(output, "desktops");
        await mkdir(profileOutput, { mode: 0o700 });
        for (const id of profiles) {
          const target = join(profileOutput, `${id}.archive`);
          await desktops.capture(id, target);
          manifest.desktops.push({ id, sha256: await fileDigest(target) });
        }
      }
      // A manifest is the completion marker for this otherwise uncommitted directory.
      const pending = join(output, ".manifest.json");
      await writeFile(pending, JSON.stringify(manifest) + "\n", { flag: "wx", mode: 0o600 });
      await rename(pending, join(output, manifestName));
      return summarize(manifest);
    } catch (error) {
      await rm(output, { recursive: true, force: true });
      throw error;
    }
  } finally {
    try { storage?.close(); } finally { unlock(); }
  }
}

async function restoreState(path: string, backupId: string, database: string, storage?: string, desktopArchive?: string): Promise<Restore | undefined> {
  if (!await fileExists(path)) return undefined;
  if (!(await lstat(path)).isFile()) throw new Error("Invalid Hyperbot restore marker");
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!record(value) || typeof value.operation !== "string" || !uuid.test(value.operation)
    || value.backup !== backupId || value.databasePath !== database || value.storage !== storage || value.desktopArchive !== desktopArchive
    || (value.databaseSha256 !== undefined && (typeof value.databaseSha256 !== "string" || !digest.test(value.databaseSha256)))) {
    throw new Error("An unfinished restore requires its original backup, database path and storage configuration including the desktop archive adapter");
  }
  return value as Restore;
}

async function writeRestore(marker: string, attempt: Restore, create: boolean): Promise<void> {
  const pending = `${marker}-${randomUUID()}`;
  await writeFile(pending, JSON.stringify(attempt), { flag: "wx", mode: 0o600 });
  try {
    if (create) await link(pending, marker);
    else await rename(pending, marker);
  } finally { await rm(pending, { force: true }); }
}

function verifyStoredArtifact(storage: ArtifactStore, { id, sha256 }: Entry): void {
  const bytes = storage.read(id);
  if (!(bytes instanceof Uint8Array) || createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`Restored artifact checksum mismatch: ${id}`);
  }
}

async function verifyStoredMemories(memories: PortableMemoryStore, input: string, stage: string, expectedDigest: string) {
  await mkdir(stage, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(stage, "memory-verification-"));
  try {
    const snapshot = join(directory, databaseName);
    await copyFile(join(input, databaseName), snapshot, constants.COPYFILE_EXCL);
    if (await fileDigest(snapshot) !== expectedDigest) throw new Error("Backup checksum mismatch: database");
    // Compare against the same migrated portable records used for the import, including legacy backups.
    new Store(snapshot).close();
    const db = new Sqlite(snapshot, { readOnly: true });
    try {
      if (!isDeepStrictEqual(structuredClone(memories.exportState()), new SqliteMemories(db).exportState())) {
        throw new Error("Restored memory state differs from the backup");
      }
    } finally { db.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function prepareRestoredDatabase(input: string, pendingDatabase: string, directory: string, manifest: Manifest,
                                       selection?: StorageSelection): Promise<void> {
  // Upgrade the staging copy before giving records to a plug-in, including older backup formats.
  new Store(pendingDatabase).close();
  const db = new Sqlite(pendingDatabase, { enableForeignKeyConstraints: true });
  let storage: OpenStorage | undefined;
  try {
    storage = openStorage(directory, selection);
    if (storage.memories) {
      const records = new SqliteMemories(db).exportState();
      const existing = structuredClone(storage.memories.exportState());
      if (existing.length) {
        if (!isDeepStrictEqual(existing, records)) throw new Error("Target memory storage already holds different records");
      } else {
        storage.memories.importState(structuredClone(records));
      }
      if (!isDeepStrictEqual(structuredClone(storage.memories.exportState()), records)) {
        throw new Error("Restored memory state differs from the backup");
      }
    }
    if (storage.artifacts) {
      for (const entry of manifest.artifacts) {
        const { id, sha256 } = entry;
        const bytes = await readFile(join(input, "artifacts", id));
        if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`Backup checksum mismatch: ${id}`);
        storage.artifacts.importArtifact(id, bytes);
        verifyStoredArtifact(storage.artifacts, entry);
      }
    }
    bindStorage(db, configuredStorage(selection), !!storage.memories);
    db.transaction(() => {
      const saveDigest = db.prepare("INSERT INTO artifact_digests (artifact_id, sha256) VALUES (?, ?) ON CONFLICT (artifact_id) DO NOTHING");
      for (const { id, sha256 } of manifest.artifacts) saveDigest.run(id, sha256);
    });
    db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    try { storage?.close(); } finally { db.close(); }
  }
}

export async function restoreBackup(source: string, database: string, desktops?: DesktopArchives,
                                    selection?: StorageSelection): Promise<BackupSummary> {
  const input = resolve(source);
  const output = dataFile(database);
  const directory = dirname(output);
  const artifacts = join(directory, "artifacts");
  const marker = join(directory, restoreMarkerName);
  const unlock = lockDataDirectory(directory);
  const bindings = configuredStorage(selection);
  const storage = bindings.length ? JSON.stringify(bindings) : undefined;
  try {
    const { manifest, manifestSha256 } = await verifiedBackup(input);
    const profiles = manifest.desktops ?? [];
    const ids = profiles.map(({ id }) => id);
    const format = manifest.desktopFormat ?? desktopHomeArchiveFormat;
    if (profiles.length && !desktops) throw new Error("Configure a desktop archive adapter or HYPERBOT_DESKTOP_IMAGE to restore desktop profiles");
    if (profiles.length && !desktops!.restoreFormats.includes(format)) throw new Error(`The desktop archive adapter cannot restore ${format}`);
    const legacyDocker = manifest.version === 1 && desktops?.id === dockerDesktopArchivesId && desktops.version === "1";
    const desktopArchive = desktops && profiles.length && !legacyDocker ? `${desktops.id}@${desktops.version}` : undefined;
    if (await hasJournal(output)) {
      throw new Error("Restore requires a new database path without existing SQLite journals");
    }
    let attempt = await restoreState(marker, manifestSha256, output, storage, desktopArchive);
    if (!attempt) {
      if (await fileExists(output) || await fileExists(artifacts)) {
        throw new Error("Restore requires a new database path and no existing artifacts directory");
      }
      attempt = { operation: randomUUID(), backup: manifestSha256, databasePath: output, storage, desktopArchive };
      if (profiles.length) await desktops!.checkRestore(ids, attempt.operation, format);
      await writeRestore(marker, attempt, true);
    }
    const stage = join(directory, `.hyperbot-restore-${attempt.operation}`);
    if (await fileExists(output)) {
      // Keep the instance offline until the published database and its files agree.
      if (await fileDigest(output) !== (attempt.databaseSha256 ?? manifest.databaseSha256)) {
        throw new Error("The restore destination database has changed");
      }
      if (selection?.artifactStore || selection?.memoryStore) {
        const storage = openStorage(directory, selection);
        try {
          if (storage.artifacts) {
            for (const entry of manifest.artifacts) verifyStoredArtifact(storage.artifacts, entry);
          }
          if (storage.memories) await verifyStoredMemories(storage.memories, input, stage, manifest.databaseSha256);
        } finally { storage.close(); }
      }
      if (!selection?.artifactStore) await checkEntries(artifacts, manifest.artifacts);
    } else {
      if (profiles.length) {
        const suffix = manifest.version === 1 ? ".tar" : ".archive";
        await desktops!.checkRestore(ids, attempt.operation, format);
        for (const id of ids) await desktops!.restore(id, join(input, "desktops", id + suffix), attempt.operation, format);
      }
      await rm(stage, { recursive: true, force: true });
      await mkdir(stage, { mode: 0o700 });
      if (!selection?.artifactStore) {
        if (await fileExists(artifacts)) {
          await checkEntries(artifacts, manifest.artifacts);
        } else {
          const pendingArtifacts = join(stage, "artifacts");
          await copyArtifacts(join(input, "artifacts"), pendingArtifacts, manifest.artifacts);
          await checkEntries(pendingArtifacts, manifest.artifacts);
          await rename(pendingArtifacts, artifacts);
        }
      }
      const pendingDatabase = join(stage, databaseName);
      await copyFile(join(input, databaseName), pendingDatabase, constants.COPYFILE_EXCL);
      if (await fileDigest(pendingDatabase) !== manifest.databaseSha256) throw new Error("Backup checksum mismatch: database");
      if (storage || manifest.artifacts.length) {
        await prepareRestoredDatabase(input, pendingDatabase, directory, manifest, selection);
        attempt.databaseSha256 = await fileDigest(pendingDatabase);
        await writeRestore(marker, attempt, false);
      }
      await link(pendingDatabase, output);
    }
    await rm(stage, { recursive: true, force: true });
    await rm(marker);
    return summarize(manifest);
  } finally { unlock(); }
}
