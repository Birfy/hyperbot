import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { ComputerInput } from "@hyperbot/contracts";
import type { ComputerBackend } from "@hyperbot/core";
import { maxComputerFrameBytes, validComputerFrame } from "./computer-frame.js";

const label = "org.hyperbot.computer-id";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const controller = "/usr/local/bin/hyperbot-desktop-control";
const imageReference = /^[a-zA-Z0-9][a-zA-Z0-9_.@:/-]{0,240}$/;

export class DockerComputerBackend implements ComputerBackend {
  readonly width = 1024;
  readonly height = 768;

  constructor(private readonly image: string, private readonly cli = "docker") {
    if (!imageReference.test(image)) throw new Error("Invalid desktop image reference");
  }

  async running(): Promise<string[]> {
    const result = await this.command(["ps", "--filter", `label=${label}`, "--format", `{{.Label "${label}"}}`],
      { timeout: 6_000 });
    return result.toString().trim().split("\n").map((value) => value.trim()).filter((value) => uuid.test(value));
  }

  async start(id: string): Promise<void> {
    const name = this.container(id);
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
        "--mount", `type=volume,source=${name}-home,target=/home/desktop`, this.image], { timeout: 30_000 });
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

  async stop(id: string): Promise<void> {
    const name = this.container(id);
    if (!(await this.running()).includes(id)) return;
    await this.command(["stop", "--time", "8", name], { timeout: 14_000 });
  }

  async snapshot(id: string, signal?: AbortSignal): Promise<Uint8Array> {
    const result = await this.command(["exec", this.container(id), "timeout", "--kill-after=1", "4",
      controller, "snapshot"], { timeout: 8_000, maxOutput: maxComputerFrameBytes, signal });
    if (!validComputerFrame(result)) throw new Error("Desktop returned an invalid PNG");
    return result;
  }

  async input(id: string, action: ComputerInput, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // Wait for the bounded in-container command before releasing the input gate.
    // Cancelling the CLI alone would leave its exec process running.
    await this.command(["exec", "-i", this.container(id), "timeout", "--kill-after=1", "4",
      controller, "input"], { timeout: 9_000, input: JSON.stringify(action) });
  }

  async clearClipboard(id: string): Promise<void> {
    await this.command(["exec", this.container(id), "timeout", "--kill-after=1", "4",
      controller, "clear-clipboard"], { timeout: 8_000 });
  }

  private container(id: string): string {
    if (!uuid.test(id)) throw new Error("Invalid computer identifier");
    return `hyperbot-computer-${id}`;
  }

  private command(args: string[], options: { timeout: number; input?: string; maxOutput?: number; signal?: AbortSignal }): Promise<Buffer> {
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
      child.once("error", reject);
      child.once("close", (status) => {
        if (status !== 0 || oversized) reject(new Error(`Desktop command failed: ${args[0]}`));
        else resolve(Buffer.concat(chunks));
      });
    });
  }
}
