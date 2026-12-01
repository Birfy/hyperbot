import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface PptxRenderer {
  check(presentation: Uint8Array, pages: number, signal: AbortSignal): Promise<void>;
}

export function libreOfficePptxRenderer({ soffice, pdfinfo }: { soffice: string; pdfinfo: string }): PptxRenderer {
  return {
    async check(presentation, pages, signal) {
      signal.throwIfAborted();
      const dir = await mkdtemp(join(tmpdir(), "hyperbot-deck-"));
      try {
        const pptx = join(dir, "check.pptx");
        const profile = pathToFileURL(join(dir, "office")).href;
        await writeFile(pptx, presentation, { signal });
        const options = { signal, timeout: 15_000, maxBuffer: 64 * 1024 };
        await exec(soffice, [`-env:UserInstallation=${profile}`, "--headless", "--convert-to", "pdf", "--outdir", dir, pptx], options);
        const { stdout } = await exec(pdfinfo, [join(dir, "check.pdf")], {
          ...options, env: { ...process.env, LC_ALL: "C" },
        });
        if (Number(/^Pages:\s+(\d+)$/m.exec(stdout)?.[1]) !== pages) {
          throw new Error("Rendered page count differs from slide count");
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
