import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { SandboxRequest, SandboxResult, SandboxRunner } from "./index.js";

const exec = promisify(execFile);
const maxReceipt = 380_000;

async function installedImage(cli: string, image: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec(cli, ["image", "inspect", "--format", "{{.Id}}", image], {
    signal, timeout: 5000, maxBuffer: 1024,
  });
  const id = stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Unable to resolve installed sandbox image");
  return id;
}

export async function hasDefaultSandboxImage(cli = "docker"): Promise<boolean> {
  return installedImage(cli, "python:3.12-slim-bookworm").then(() => true, () => false);
}

export async function dockerPythonRunner({ cli = "docker", image }: { cli?: string; image: string }): Promise<SandboxRunner> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,254}$/.test(image)) throw new Error("Specify an installed Python sandbox image");
  const launcher = await readFile(new URL("../runner/python.py", import.meta.url), "utf8");
  return {
    id: "docker-python",
    supportsBash: true,
    async run(request, signal) {
      const name = `hyperbot-sandbox-${randomUUID()}`;
      const imageId = await installedImage(cli, image, signal);
      try {
        await exec(cli, [
          "create", "-i", "--name", name, "--pull=never", "--network=none", "--read-only",
          "--tmpfs", "/work:rw,nosuid,nodev,noexec,size=32m,mode=1777", "--memory=160m",
          "--memory-swap=160m", "--cpus=1", "--pids-limit=24", "--cap-drop=ALL",
          "--security-opt=no-new-privileges", "--user=10001:10001", "--workdir=/work",
          "--entrypoint=python3", imageId, "-I", "-c", launcher,
        ], { timeout: 8000, maxBuffer: 2048 });
        signal.throwIfAborted();
        return await runContainer(cli, name, request, signal);
      } finally {
        await exec(cli, ["rm", "-f", name], { timeout: 10_000, maxBuffer: 4096 }).catch(() => undefined);
      }
    },
  };
}

function runContainer(cli: string, name: string, input: SandboxRequest, signal: AbortSignal): Promise<SandboxResult> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(24_000)]);
  return new Promise((resolve, reject) => {
    const child = spawn(cli, ["start", "-a", "-i", name], { signal: deadline, stdio: ["pipe", "pipe", "ignore"] });
    const output: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxReceipt) child.kill("SIGKILL");
      else output.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", reject);
    child.once("close", code => {
      if (code !== 0 || bytes > maxReceipt) return reject(new Error("Sandbox did not return a bounded receipt"));
      try {
        const reply: SandboxResult = JSON.parse(Buffer.concat(output).toString("utf8"));
        if (!["completed", "timed_out"].includes(reply.status) || typeof reply.stdout !== "string"
          || typeof reply.stderr !== "string" || (reply.exitCode !== null && !Number.isInteger(reply.exitCode))
          || (reply.file !== undefined && typeof reply.file !== "string")) {
          throw new Error("Invalid sandbox receipt");
        }
        resolve(reply);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
