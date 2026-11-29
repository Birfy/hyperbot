import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactStore } from "@hyperbot/core";

export class FileArtifactStore implements ArtifactStore {
  constructor(private directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  put(id: string, bytes: Uint8Array): void {
    const target = this.path(id);
    const temp = join(this.directory, `.partial-${randomUUID()}`);
    try {
      writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
      renameSync(temp, target);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  read(id: string): Uint8Array {
    return readFileSync(this.path(id));
  }

  private path(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid artifact ID");
    return join(this.directory, id);
  }
}

export class MemoryArtifactStore implements ArtifactStore {
  private readonly files = new Map<string, Uint8Array>();

  put(id: string, bytes: Uint8Array): void { this.files.set(id, Uint8Array.from(bytes)); }

  read(id: string): Uint8Array {
    const bytes = this.files.get(id);
    if (!bytes) throw new Error("Missing artifact");
    return Uint8Array.from(bytes);
  }
}
