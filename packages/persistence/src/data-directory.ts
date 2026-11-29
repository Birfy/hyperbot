import { existsSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const restoreMarkerName = ".hyperbot-restore.json";
const lockName = ".hyperbot-instance.sqlite";

export function dataFile(path: string): string {
  const file = resolve(path);
  if (["artifacts", lockName, restoreMarkerName].includes(basename(file))) {
    throw new Error("This database filename is reserved by Hyperbot");
  }
  return file;
}

export function lockDataDirectory(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return lockFile(join(directory, lockName), "The Hyperbot data directory is in use. Stop its server or maintenance command first.");
}

export function lockFile(path: string, lockedMessage: string): () => void {
  const guard = new DatabaseSync(path, { timeout: 0 });
  try {
    // The operating system releases this lock when the process exits, including after a crash.
    guard.exec("BEGIN EXCLUSIVE");
  } catch (cause) {
    guard.close();
    if ((cause as { errcode?: number } | undefined)?.errcode === 5) {
      throw new Error(lockedMessage, { cause });
    }
    throw cause;
  }
  return () => guard.close();
}

export function requireRestoredDirectory(directory: string): void {
  if (existsSync(join(directory, restoreMarkerName))) {
    throw new Error("A Hyperbot restore is unfinished. Rerun restore with the same backup before starting the server.");
  }
}
