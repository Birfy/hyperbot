import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { SandboxRequest, SandboxResult, SandboxRunner } from "./index.js";
import { outputLimit } from "./output.js";
import { parsePackages, type SandboxPackages } from "./packages.js";

const exec = promisify(execFile);
const defaultSandboxImage = "hyperbot-sandbox:python3.12";

async function installedImage(cli: string, image: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec(cli, ["image", "inspect", "--format", "{{.Id}}", image], {
    signal, timeout: 5000, maxBuffer: 1024,
  });
  const id = stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new Error("Unable to resolve installed sandbox image");
  return id;
}

export async function hasDefaultSandboxImage(cli = "docker"): Promise<boolean> {
  return installedImage(cli, defaultSandboxImage).then(() => true, () => false);
}

// Build only from validated package names. No task code, attachments, or host files enter the build context.
async function imageWithPackages(cli: string, base: string, packages: SandboxPackages, signal: AbortSignal) {
  const baseTag = `hyperbot-sandbox-base:${base.slice(7)}`;
  const recipe = [`FROM ${baseTag}`];
  if (packages.apt.length) recipe.push(`RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${packages.apt.join(" ")} && rm -rf /var/lib/apt/lists/*`);
  if (packages.pip.length) recipe.push(`RUN python -m pip --isolated --disable-pip-version-check install --index-url https://pypi.org/simple --no-cache-dir --only-binary=:all: ${packages.pip.join(" ")}`);
  const dockerfile = recipe.join("\n") + "\n";
  const tag = "hyperbot-sandbox-deps:" + createHash("sha256").update(dockerfile).digest("hex");
  try { return await installedImage(cli, tag, signal); }
  catch { signal.throwIfAborted(); }

  await exec(cli, ["image", "tag", base, baseTag], { timeout: 5000, signal });
  const build = exec(cli, ["build", "--progress=plain", "-t", tag, "-"], {
    signal, timeout: 110_000, maxBuffer: 8 * 1024 * 1024,
  });
  build.child.stdin?.on("error", () => {});
  build.child.stdin?.end(dockerfile);
  await build;
  return installedImage(cli, tag, signal);
}

export async function dockerPythonRunner({ cli = "docker", image = defaultSandboxImage }: { cli?: string; image?: string }): Promise<SandboxRunner> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,254}$/.test(image)) throw new Error("Specify an installed Python sandbox image");
  const launcher = await readFile(new URL("../runner/python.py", import.meta.url), "utf8");
  return {
    id: "docker-python",
    supportsBash: true,
    supportsPackages: image === defaultSandboxImage,
    async run(request, signal) {
      const name = `hyperbot-sandbox-${randomUUID()}`;
      let imageId = await installedImage(cli, image, signal);
      const { packages, ...task } = request;
      if (packages !== undefined) {
        const validated = parsePackages(packages);
        if (!validated || image !== defaultSandboxImage) throw new Error("Unsupported sandbox package request");
        if (validated.apt.length || validated.pip.length) {
          try { imageId = await imageWithPackages(cli, imageId, validated, signal); }
          catch (error) {
            signal.throwIfAborted();
            const failure = error as { stderr?: string; killed?: boolean };
            const diagnostic = failure.stderr?.split("\n").filter(line =>
              /(?:ERROR:|E: |Could not |Unable to )/.test(line)).slice(0, 3).join("\n").slice(0, 2000);
            return { status: "package_install_failed", exitCode: null, stdout: "",
              stderr: failure.killed ? "Package installation timed out" : diagnostic || "Could not prepare the requested packages" };
          }
        }
      }
      try {
        await exec(cli, [
          "create", "-i", "--name", name, "--pull=never", "--network=none", "--read-only",
          "--tmpfs", "/work:rw,nosuid,nodev,noexec,size=32m,mode=1777", "--memory=160m",
          "--memory-swap=160m", "--cpus=1", "--pids-limit=24", "--cap-drop=ALL",
          "--security-opt=no-new-privileges", "--user=10001:10001", "--workdir=/work",
          "--entrypoint=python3", imageId, "-I", "-c", launcher,
        ], { timeout: 8000, maxBuffer: 2048 });
        signal.throwIfAborted();
        return await runContainer(cli, name, task, signal);
      } finally {
        await exec(cli, ["rm", "-f", name], { timeout: 10_000, maxBuffer: 4096 }).catch(() => undefined);
      }
    },
  };
}

function runContainer(cli: string, name: string, input: SandboxRequest, signal: AbortSignal): Promise<SandboxResult> {
  // Base64 expansion plus JSON-escaped stdout and stderr. The decoded artifact is validated by the plugin.
  const limit = outputLimit(input.output);
  const maxReceipt = 4 * Math.ceil(limit / 3) + 48_000;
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
          || (reply.file !== undefined && typeof reply.file !== "string")
          || (reply.outputSize !== undefined && (!Number.isSafeInteger(reply.outputSize) || reply.outputSize < 0))) {
          throw new Error("Invalid sandbox receipt");
        }
        resolve(reply);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ ...input, outputLimit: limit }));
  });
}
