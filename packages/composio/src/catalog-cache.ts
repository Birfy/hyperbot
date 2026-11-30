import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface CatalogToolkit { slug: string; name: string; noAuth: boolean }

interface CatalogSnapshot {
  version: 1;
  project: string;
  toolkits: CatalogToolkit[];
}

function isToolkit(item: unknown): item is CatalogToolkit {
  if (!item || typeof item !== "object") return false;
  const entry = item as Partial<CatalogToolkit>;
  return typeof entry.slug === "string" && typeof entry.name === "string" && typeof entry.noAuth === "boolean";
}

export function toolkitCatalogFile(path: string, apiKey: string) {
  const project = createHash("sha256").update(apiKey).digest("hex");
  return {
    async load(): Promise<CatalogToolkit[] | undefined> {
      try {
        const saved = JSON.parse(await readFile(path, "utf8")) as Partial<CatalogSnapshot> | null;
        if (saved?.version === 1 && saved.project === project
          && Array.isArray(saved.toolkits) && saved.toolkits.every(isToolkit)) return saved.toolkits;
      } catch { /* A missing or unreadable cache is a cold start. */ }
    },
    async save(toolkits: CatalogToolkit[]): Promise<void> {
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify({ version: 1, project, toolkits } satisfies CatalogSnapshot),
          { flag: "wx", mode: 0o600 });
        await rename(temp, path);
      } catch {
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}
