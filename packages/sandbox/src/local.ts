import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { confine, SandboxUnavailableError } from "../upstream/dsh-local.mjs";

export type LocalBashMode = "read-only" | "workspace-write" | "danger-full-access";

export interface LocalBashRequest {
  command: string;
  workspaceRoot: string;
  mode?: LocalBashMode;
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface LocalBashResult {
  status: "completed" | "timed_out" | "sandbox_unavailable" | "invalid_request";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  mode: LocalBashMode;
  enforcement?: "full" | "partial" | "none";
  next?: string;
}

const maxCommand = 12_000;
const maxOutput = 200_000;
const recovery = {
  invalid_request: "Supply a Bash command up to 12,000 characters.",
  sandbox_unavailable:
    "No OS process sandbox is usable on this host (Linux needs bubblewrap or Landlock; macOS needs sandbox-exec). The command was not run unconfined.",
  timed_out: "Reduce the amount of work or split the command into smaller steps.",
} as const;

function resolveWorkspace(root: string): string | undefined {
  try {
    return realpathSync(root);
  } catch {
    return undefined;
  }
}

function collect(stream: NodeJS.ReadableStream, limit: number): { text: () => string; truncated: () => boolean } {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    if (truncated) return;
    if (bytes + chunk.length > limit) {
      chunks.push(chunk.subarray(0, Math.max(0, limit - bytes)));
      bytes = limit;
      truncated = true;
      return;
    }
    chunks.push(chunk);
    bytes += chunk.length;
  });
  return {
    text: () => Buffer.concat(chunks).toString("utf8"),
    truncated: () => truncated,
  };
}

async function spawnArgv(
  argv: readonly string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  return await new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd,
      env: process.env,
      signal: deadline,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = collect(child.stdout, maxOutput);
    const stderr = collect(child.stderr, maxOutput);
    child.once("error", error => {
      if ((error as NodeJS.ErrnoException).name === "AbortError") {
        resolve({ exitCode: null, stdout: stdout.text(), stderr: stderr.text(), timedOut: true });
        return;
      }
      reject(error);
    });
    child.once("close", code => {
      const textOut = stdout.text() + (stdout.truncated() ? "\n...[stdout truncated]" : "");
      const textErr = stderr.text() + (stderr.truncated() ? "\n...[stderr truncated]" : "");
      resolve({
        exitCode: typeof code === "number" ? code : null,
        stdout: textOut,
        stderr: textErr,
        timedOut: deadline.aborted && !signal.aborted,
      });
    });
  });
}

/** Run a host Bash command under DSH local OS confinement, or unconfined for explicit danger-full-access. */
export async function runLocalBash(request: LocalBashRequest): Promise<LocalBashResult> {
  const mode = request.mode ?? "workspace-write";
  if (typeof request.command !== "string" || !request.command.trim() || request.command.length > maxCommand) {
    return {
      status: "invalid_request",
      exitCode: null,
      stdout: "",
      stderr: "",
      mode,
      next: recovery.invalid_request,
    };
  }
  const workspaceRoot = resolveWorkspace(request.workspaceRoot);
  if (!workspaceRoot) {
    return {
      status: "invalid_request",
      exitCode: null,
      stdout: "",
      stderr: "",
      mode,
      next: "Set HYPERBOT_LOCAL_WORKSPACE to an existing directory.",
    };
  }

  const argv = ["bash", "-lc", request.command] as const;
  const timeoutMs = request.timeoutMs ?? 60_000;
  try {
    request.signal.throwIfAborted();
    let spawnArgvList: string[];
    let enforcement: LocalBashResult["enforcement"];
    if (mode === "danger-full-access") {
      // Match DSH: danger-full-access bypasses confinement only when explicitly requested.
      spawnArgvList = [...argv];
      enforcement = "none";
    } else {
      const confined = await confine([...argv], { mode, workspaceRoot }, request.signal);
      spawnArgvList = confined.argv;
      enforcement = confined.enforcement;
    }
    const result = await spawnArgv(spawnArgvList, workspaceRoot, request.signal, timeoutMs);
    if (result.timedOut) {
      return {
        status: "timed_out",
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        mode,
        enforcement,
        next: recovery.timed_out,
      };
    }
    return {
      status: "completed",
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      mode,
      enforcement,
      ...(result.exitCode !== 0
        ? { next: "Review stderr, correct the command, and verify its exit status." }
        : {}),
    };
  } catch (error) {
    request.signal.throwIfAborted();
    if (error instanceof SandboxUnavailableError || (error as { code?: string }).code === "SANDBOX_UNAVAILABLE") {
      return {
        status: "sandbox_unavailable",
        exitCode: null,
        stdout: "",
        stderr: String((error as Error).message ?? error),
        mode,
        next: recovery.sandbox_unavailable,
      };
    }
    return {
      status: "sandbox_unavailable",
      exitCode: null,
      stdout: "",
      stderr: String((error as Error).message ?? error),
      mode,
      next: recovery.sandbox_unavailable,
    };
  }
}

export function defaultLocalWorkspace(env: NodeJS.ProcessEnv = process.env): string {
  return env.HYPERBOT_LOCAL_WORKSPACE?.trim() || process.cwd();
}
