import { dockerDesktopArchivesId } from "@hyperbot/computer-protocol";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { promisify } from "node:util";
import { desktopHomeArchiveFormat, type DesktopArchives } from "@hyperbot/core";
import { desktopHomeVolume, validateDesktopImage } from "./docker-computer.js";

const runFile = promisify(execFile);
const restoreLabel = "org.hyperbot.restore-id";
const desktopHome = "/home/desktop";


export class DockerDesktopArchives implements DesktopArchives {
  readonly id = dockerDesktopArchivesId;
  readonly version = "1";
  readonly format = desktopHomeArchiveFormat;
  readonly restoreFormats = [desktopHomeArchiveFormat];

  constructor(private readonly image: string, private readonly cli = "docker") {
    validateDesktopImage(image);
  }

  async captureIds(ids: readonly string[]): Promise<string[]> {
    const existing = await this.volumes();
    const selected = ids.filter((id) => existing.has(desktopHomeVolume(id)));
    if (selected.length) await this.command(["image", "inspect", "--format", "{{.Id}}", this.image]);
    for (const id of selected) await this.requireUnused(id);
    return selected;
  }

  async capture(id: string, target: string): Promise<void> {
    await this.requireUnused(id);
    const file = await open(target, "wx", 0o600);
    try {
      await this.transfer(id, true, file.fd);
    } finally {
      await file.close();
    }
  }

  async checkRestore(ids: readonly string[], operation: string): Promise<void> {
    if (ids.length) await this.command(["image", "inspect", "--format", "{{.Id}}", this.image]);
    const existing = await this.volumes();
    for (const id of ids) {
      if (!existing.has(desktopHomeVolume(id))) continue;
      await this.requireOwnedVolume(id, operation);
      await this.requireUnused(id);
    }
  }

  async restore(id: string, source: string, operation: string): Promise<void> {
    const name = desktopHomeVolume(id);
    if ((await this.volumes()).has(name)) {
      // Rebuild a volume left behind by this same unpublished restore.
      await this.requireOwnedVolume(id, operation);
      await this.requireUnused(id);
      await this.command(["volume", "rm", name]);
    }
    await this.command(["volume", "create", "--label", `${restoreLabel}=${operation}`, name]);
    await this.requireOwnedVolume(id, operation);
    const file = await open(source, "r");
    try {
      await this.transfer(id, false, file.fd);
    } finally {
      await file.close();
    }
  }

  private async volumes(): Promise<Set<string>> {
    return new Set((await this.command(["volume", "ls", "--quiet"])).split("\n"));
  }

  private async requireOwnedVolume(id: string, operation: string): Promise<void> {
    const owner = await this.command(["volume", "inspect", "--format", `{{index .Labels "${restoreLabel}"}}`, desktopHomeVolume(id)]);
    if (owner !== operation) throw new Error(`Desktop volume for ${id} already exists on the target Docker engine`);
  }

  private async requireUnused(id: string): Promise<void> {
    const containers = await this.command(["ps", "--filter", `volume=${desktopHomeVolume(id)}`, "--quiet"]);
    if (containers) throw new Error(`Sleep the computer for ${id} before copying its profile`);
  }

  private async command(args: string[]): Promise<string> {
    try {
      return (await runFile(this.cli, args, { timeout: 15_000 })).stdout.trim();
    } catch (cause) {
      throw new Error(`Docker maintenance command failed: ${args.slice(0, 2).join(" ")}`, { cause });
    }
  }

  private async transfer(id: string, reading: boolean, archive: number): Promise<void> {
    const name = `hyperbot-profile-copy-${randomUUID()}`;
    const mount = `type=volume,source=${desktopHomeVolume(id)},target=${desktopHome}`;
    const command = reading
      ? ["--entrypoint", "/bin/tar", this.image, "-C", desktopHome, "-cf", "-", "."]
      : ["--entrypoint", "/bin/sh", this.image, "-c",
        "find /home/desktop -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && exec tar --no-same-owner --same-permissions -C /home/desktop -xf -"];
    try {
      await new Promise<void>((complete, fail) => {
        const child = spawn(this.cli, ["run", "--rm", "--pull=never", "--name", name, "--network", "none",
          "--user", "10001:10001", "--cap-drop", "ALL", "--security-opt=no-new-privileges", "--read-only",
          "--mount", reading ? `${mount},readonly,volume-nocopy` : mount, ...(!reading ? ["-i"] : []), ...command], {
          stdio: reading ? ["ignore", archive, "ignore"] : [archive, "ignore", "ignore"],
          signal: AbortSignal.timeout(5 * 60_000),
        });
        child.once("error", fail);
        child.once("close", (code) => code === 0 ? complete() : fail(new Error(`Profile transfer exited with status ${code}`)));
      });
    } catch (cause) {
      await this.command(["rm", "--force", name]).catch(() => {});
      throw new Error(`Could not ${reading ? "back up" : "restore"} the desktop profile for ${id}`, { cause });
    }
  }
}
