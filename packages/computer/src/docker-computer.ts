import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Artifact, ComputerInput } from "@hyperbot/contracts";
import { maxDesktopArtifactBytes, type ComputerBackend, type DesktopBrowserCommand, type ComputerShellRequest } from "@hyperbot/core";
import { DesktopExportError, desktopHeight, desktopIdPattern, desktopRevision, desktopShellTimeoutMs, desktopWidth, maxComputerFrameBytes, maxDesktopBrowserBytes,
  maxDesktopShellBytes, maxDesktopWindowBytes, parseShellCommand, validComputerFrame } from "@hyperbot/computer-protocol";

const label = "org.hyperbot.computer-id";
const controller = "/usr/local/bin/hyperbot-desktop-control";
const imageReference = /^[a-zA-Z0-9][a-zA-Z0-9_.@:/-]{0,240}$/;

export function desktopContainerName(id: string): string {
  if (!desktopIdPattern.test(id)) throw new Error("Invalid computer identifier");
  return `hyperbot-computer-${id}`;
}

export function desktopHomeVolume(id: string): string {
  return `${desktopContainerName(id)}-home`;
}

export function validateDesktopImage(image: string): void {
  if (!imageReference.test(image)) throw new Error("Invalid desktop image reference");
}

export class DockerComputerBackend implements ComputerBackend {
  readonly width = desktopWidth;
  readonly height = desktopHeight;
  private imageId?: string;

  constructor(private readonly image: string, private readonly cli = "docker") {
    validateDesktopImage(image);
  }

  checkpointRevision(): string | undefined {
    return this.imageId && desktopRevision("docker-v1", this.imageId, this.cli, process.env.DOCKER_HOST ?? "", process.env.DOCKER_CONTEXT ?? "");
  }

  async running(): Promise<string[]> {
    await this.resolveImage();
    const result = await this.command(["ps", "--filter", `label=${label}`, "--format", `{{.Label "${label}"}}`],
      { timeout: 6_000 });
    return result.toString().trim().split("\n").map((value) => value.trim()).filter((value) => desktopIdPattern.test(value));
  }

  async start(id: string): Promise<void> {
    const name = desktopContainerName(id);
    const image = await this.resolveImage();
    const existing = await this.command(["ps", "-a", "--filter", `label=${label}=${id}`, "--filter", `name=^/${name}$`,
      "--format", "{{.State}}"], { timeout: 6_000 });
    const state = existing.toString().trim();
    if (state && state !== "running") await this.command(["start", name], { timeout: 20_000 });
    if (!state) {
      const network = `${name}-network`;
      const networks = await this.command(["network", "ls", "--filter", `label=${label}=${id}`,
        "--filter", `name=^${network}$`, "--format", "{{.Name}}"], { timeout: 6_000 });
      if (networks.toString().trim() !== network) {
        await this.command(["network", "create", "--driver", "bridge", "--label", `${label}=${id}`, network],
          { timeout: 10_000 });
      }
      await this.command(["run", "--detach", "--pull=never", "--name", name, "--label", `${label}=${id}`,
        "--init", "--network", network, "--user", "10001:10001", "--cap-drop=ALL", "--security-opt=no-new-privileges",
        "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=128m", "--pids-limit", "256", "--cpus", "1.5",
        "--memory", "1200m", "--shm-size", "256m",
        "--mount", `type=volume,source=${desktopHomeVolume(id)},target=/home/desktop`, image], { timeout: 30_000 });
    }
    const deadline = Date.now() + 12_000;
    while (true) {
      try {
        await this.command(["exec", name, controller, "ready"], { timeout: 2400 });
        return;
      } catch {
        if (Date.now() >= deadline) throw new Error("Desktop did not become ready");
        await sleep(300);
      }
    }
  }

  private async resolveImage(): Promise<string> {
    if (this.imageId) return this.imageId;
    const result = await this.command(["image", "inspect", "--format", "{{.Id}}", this.image], { timeout: 6_000, maxOutput: 1024 });
    const id = result.toString().trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Docker returned an invalid desktop image ID");
    return this.imageId ??= id;
  }

  async stop(id: string): Promise<void> {
    const name = desktopContainerName(id);
    if (!(await this.running()).includes(id)) return;
    await this.command(["stop", "--time", "8", name], { timeout: 14_000 });
  }

  async snapshot(id: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const result = await this.command(["exec", desktopContainerName(id), "timeout", "--kill-after=1", "7",
      controller, "snapshot"], { timeout: 10_000, maxOutput: maxComputerFrameBytes });
    signal?.throwIfAborted();
    if (!validComputerFrame(result)) throw new Error("Desktop returned an invalid PNG");
    return result;
  }

  async readWindow(id: string, application: string | null, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const result = await this.command(["exec", "-i", desktopContainerName(id), "timeout", "--kill-after=1", "9",
      controller, "read-window"], { timeout: 13_000, maxOutput: maxDesktopWindowBytes, input: JSON.stringify(application) });
    signal?.throwIfAborted();
    return result.toString("utf8").trimEnd();
  }

  async input(id: string, action: ComputerInput, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // Wait for the bounded in-container command before releasing the input gate.
    // Cancelling the CLI alone would leave its exec process running.
    const navigation = action.type === "open_url";
    await this.command(["exec", "-i", desktopContainerName(id), "timeout", "--kill-after=1", navigation ? "12" : "4",
      controller, "input"], { timeout: navigation ? 15_000 : 9_000, input: JSON.stringify(action) });
  }

  async runShell(id: string, request: ComputerShellRequest, signal?: AbortSignal): Promise<string> {
    if (!desktopIdPattern.test(request.runId) || !parseShellCommand(request.command)) throw new Error("Invalid desktop shell request");
    const script = await readFile(new URL("../runner/shell.py", import.meta.url), "utf8");
    const name = desktopContainerName(id);
    const invocation = randomUUID();
    const marker = `/tmp/hyperbot-shell-${invocation}`;
    signal?.throwIfAborted();
    let cancellation: Promise<Buffer | undefined> | undefined;
    const cancel = () => { cancellation = this.command(["exec", name, "touch", "--", marker], { timeout: 5000 }).catch(() => undefined); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      // Keep the desktop lease until the supervisor has reaped the command tree.
      const bytes = await this.command(["exec", "-i", name, "python3", "-I", "-c", script, invocation, String(desktopShellTimeoutMs / 1000)],
        { timeout: desktopShellTimeoutMs + 8000, input: JSON.stringify(request), maxOutput: maxDesktopShellBytes });
      signal?.throwIfAborted();
      return bytes.toString("utf8").trimEnd();
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (cancellation) {
        await cancellation;
        await this.command(["exec", name, "rm", "-f", "--", marker], { timeout: 5000 }).catch(() => {});
      }
    }
  }

  async browser(id: string, action: DesktopBrowserCommand, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const result = await this.command(["exec", "-i", desktopContainerName(id), "timeout", "--kill-after=1", "12",
      controller, "browser"], { timeout: 15_000, maxOutput: maxDesktopBrowserBytes, input: JSON.stringify(action) });
    signal?.throwIfAborted();
    return result.toString("utf8").trimEnd();
  }

  async clearClipboard(id: string): Promise<void> {
    await this.command(["exec", desktopContainerName(id), "timeout", "--kill-after=1", "4",
      controller, "clear-clipboard"], { timeout: 8_000 });
  }

  exportFile(id: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.command(["exec", "-i", desktopContainerName(id), "timeout", "--kill-after=1", "5", controller, "export-file"],
      { timeout: 9_000, maxOutput: maxDesktopArtifactBytes, input: JSON.stringify(path), signal });
  }

  async stageArtifact(id: string, runId: string, artifact: Pick<Artifact, "id" | "name">,
                      bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    if (bytes.byteLength > maxDesktopArtifactBytes) throw new Error("Desktop attachment is too large");
    signal?.throwIfAborted();
    // Allow the bounded in-container write to finish before relinquishing the desktop gate.
    const result = await this.command(["exec", "-i", desktopContainerName(id), "timeout", "--kill-after=1", "7",
      controller, "stage-artifact", runId, artifact.id, artifact.name], { timeout: 11_000, maxOutput: 1024, input: bytes });
    signal?.throwIfAborted();
    const expected = `/tmp/hyperbot-inputs/${runId}/${artifact.id}/${artifact.name}`;
    if (result.toString("utf8").trimEnd() !== expected) throw new Error("Desktop returned an invalid attachment path");
    return expected;
  }

  private command(args: string[], options: { timeout: number; input?: string | Uint8Array; maxOutput?: number; signal?: AbortSignal }): Promise<Buffer> {
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeout)])
      : AbortSignal.timeout(options.timeout);
    return new Promise((resolve, reject) => {
      const child = spawn(this.cli, args, { stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
      const chunks: Buffer[] = [];
      let size = 0;
      let oversized = false;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > (options.maxOutput ?? 128_000)) {
          oversized = true;
          child.kill("SIGKILL");
        } else chunks.push(chunk);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.input);
      child.once("error", error => {
        if (args.at(-1) === "export-file" && signal.aborted && !options.signal?.aborted) {
          reject(new DesktopExportError("computer_export_timeout"));
        } else reject(error);
      });
      child.once("close", (status) => {
        if (args.at(-1) === "export-file" && (status !== 0 || oversized)) {
          const code = oversized || status === 65 ? "computer_file_rejected"
            : status === 66 ? "computer_file_unavailable"
            : status === 124 || status === 137 ? "computer_export_timeout" : "computer_export_failed";
          reject(new DesktopExportError(code, status ?? undefined));
        } else if (status !== 0 || oversized) reject(new Error(`Desktop command failed: ${args[0]}`));
        else resolve(Buffer.concat(chunks));
      });
    });
  }
}
