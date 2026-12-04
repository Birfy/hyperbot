#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { launch, ready, stop } from "./child-services.js";

process.umask(0o077);

function apiToken(): string {
  const token = process.env.HYPERBOT_API_TOKEN;
  if (!token || !/^[\x21-\x7e]{24,}$/.test(token)) {
    throw new Error("HYPERBOT_API_TOKEN requires at least 24 printable characters");
  }
  return token;
}

async function serve() {
  const token = apiToken();
  const workerToken = process.env.HYPERBOT_WORKER_TOKEN ?? randomBytes(32).toString("hex");
  if (token === workerToken || !/^[\x21-\x7e]{24,}$/.test(workerToken)) {
    throw new Error("The Worker requires a distinct credential with at least 24 printable characters");
  }
  const archives = new URL("../../worker/worker.py", import.meta.url);
  const workerFile = existsSync(archives) ? archives : new URL("../../../packages/agent-core/worker/worker.py", import.meta.url);
  const bundledPython = new URL("../../.venv/bin/python", import.meta.url);
  const python = process.env.HYPERBOT_PYTHON
    || (existsSync(bundledPython) ? fileURLToPath(bundledPython) : existsSync(".venv/bin/python") ? ".venv/bin/python" : "python3.12");
  const shutdown = new AbortController();
  const close = () => shutdown.abort();
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  const stopped = new Promise((resolve) => shutdown.signal.addEventListener("abort", resolve, { once: true }));
  let worker: ReturnType<typeof launch> | undefined;
  let server: ReturnType<typeof launch> | undefined;
  try {
    worker = launch(python, fileURLToPath(workerFile), {
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: process.env.HYPERBOT_WORKER_PORT ?? "0",
      HYPERBOT_API_TOKEN: undefined,
    });
    const workerUrl = await ready(worker, "Hyperbot worker", shutdown.signal);
    shutdown.signal.throwIfAborted();
    server = launch(process.execPath, fileURLToPath(new URL("./main.js", import.meta.url)), {
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_URL: workerUrl,
    });
    await Promise.race([
      stopped,
      worker.exited.then((status) => { throw new Error(`Hyperbot Worker exited (${status})`); }),
      server.exited.then((status) => { throw new Error(`Hyperbot API exited (${status})`); }),
    ]);
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    try {
      if (await stop(server, 30_000) === "SIGKILL") process.exitCode = 1;
    } finally {
      await stop(worker);
      process.off("SIGINT", close);
      process.off("SIGTERM", close);
    }
  }
}

async function doctor() {
  const url = new URL(process.env.HYPERBOT_API_URL ?? `http://127.0.0.1:${process.env.HYPERBOT_PORT ?? 8701}`);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    || url.username || url.password) throw new Error("HYPERBOT_API_URL must be a loopback HTTP URL without credentials");
  const response = await fetch(new URL("/v1/diagnostics", url), {
    headers: { authorization: `Bearer ${apiToken()}` }, signal: AbortSignal.timeout(7_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`Hyperbot diagnostics returned HTTP ${response.status}`);
  const result = await response.json() as { ready?: boolean };
  console.log(JSON.stringify(result, null, 2));
  if (result.ready !== true) process.exitCode = 1;
}

try {
  const [command = "serve", ...args] = process.argv.slice(2);
  if (args.length || (command !== "serve" && command !== "doctor" && command !== "--help")) {
    throw new Error("Usage: hyperbot-headless [serve|doctor]");
  }
  if (command === "serve") await serve();
  else if (command === "doctor") await doctor();
  else console.log("Usage: hyperbot-headless [serve|doctor]");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
