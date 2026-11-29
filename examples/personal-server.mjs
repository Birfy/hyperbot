import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { lockFile } from "../packages/persistence/dist/data-directory.js";
import { openPersonalBot } from "./personal-profile.mjs";
import { personalDirectory, personalSessionPath, publishPersonalSession } from "./personal-local.mjs";

if (existsSync(".env")) process.loadEnvFile();
process.umask(0o077);

function launch(command, file, env, args = []) {
  const child = spawn(command, [file, ...args], { detached: process.platform !== "win32",
    env: { ...process.env, ...env, HYPERBOT_STOP_WITH_PARENT: "1" },
    stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => { /* The child may have exited before the pipe is closed. */ });
  child.stdout.pipe(process.stdout, { end: false });
  const exited = new Promise((done) => {
    child.once("exit", (code, signal) => done(signal ?? code));
    child.once("error", (error) => done(error.message));
  });
  return { child, exited };
}

async function ready({ child, exited }, label, stopping) {
  const result = Promise.withResolvers();
  const signal = AbortSignal.any([stopping, AbortSignal.timeout(45_000)]);
  signal.throwIfAborted();
  const abort = () => result.reject(new Error(`${label} did not finish starting.`));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const prefix = `${label} listening at `;
    if (!line.startsWith(prefix)) return;
    const address = line.slice(prefix.length);
    if (/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(address)) result.resolve(address);
  });
  void exited.then((status) => result.reject(new Error(`${label} exited during startup (${status}).`)));
  signal.addEventListener("abort", abort, { once: true });
  try { return await result.promise; }
  finally {
    signal.removeEventListener("abort", abort);
    lines.close();
    child.stdout.resume();
  }
}

async function stop(service, graceMs = 3_000) {
  if (!service) return;
  const { child, exited } = service;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin.end();
  const force = setTimeout(() => child.kill("SIGKILL"), graceMs);
  try { return await exited; }
  finally { clearTimeout(force); }
}

async function serve() {
  const directory = personalDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const unlock = lockFile(join(directory, ".personal-launcher.sqlite"), "This personal Bot is already running.");
  const shutdown = new AbortController();
  const close = () => shutdown.abort();
  const stopped = new Promise((resolve) => shutdown.signal.addEventListener("abort", () => resolve({ service: "shutdown" }), { once: true }));
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  let migration;
  let worker;
  let server;
  try {
    rmSync(personalSessionPath(), { force: true });
    const token = randomBytes(32).toString("hex");
    const workerToken = randomBytes(32).toString("hex");
    const python = process.env.HYPERBOT_PYTHON || (existsSync(".venv/bin/python") ? ".venv/bin/python" : "python3.12");
    const startWorker = (port) => launch(python, "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: port, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_API_TOKEN: "",
    });
    let recoveries = 0;
    let workerReadyAt;
    async function startReadyWorker(port, signal) {
      for (;;) {
        signal.throwIfAborted();
        worker = startWorker(port);
        try {
          const address = await ready(worker, "Hyperbot worker", signal);
          signal.throwIfAborted();
          workerReadyAt = performance.now();
          return address;
        } catch (error) {
          signal.throwIfAborted();
          if (recoveries >= 3) throw error;
          recoveries += 1;
          console.error(error instanceof Error ? error.message : error);
          await stop(worker);
          await sleep(250, undefined, { signal });
        }
      }
    }
    const serverFile = "apps/server/dist/main.js";
    const serverEnv = {
      HYPERBOT_PORT: "0", HYPERBOT_DB: join(directory, "hyperbot.sqlite"),
      HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL_KEY: "",
      HYPERBOT_DISABLED_FEATURES: ["group-chat", process.env.HYPERBOT_DISABLED_FEATURES].filter(Boolean).join(","),
      HYPERBOT_MAX_ACTIVE_RUNS: "1",
    };
    migration = launch(process.execPath, serverFile, { ...serverEnv, HYPERBOT_WORKER_URL: "http://127.0.0.1:8702" }, ["--migrate-only"]);
    const migrationStatus = await Promise.race([migration.exited, stopped]);
    shutdown.signal.throwIfAborted();
    if (migrationStatus !== 0) throw new Error(`Hyperbot database migration failed (${migrationStatus}).`);
    const workerUrl = await startReadyWorker("0", shutdown.signal);
    server = launch(process.execPath, serverFile, { ...serverEnv, HYPERBOT_WORKER_URL: workerUrl });
    const baseUrl = await ready(server, "Hyperbot API", shutdown.signal);
    const client = new HyperbotClient(baseUrl, token);
    const bot = await openPersonalBot(client, process.env.HYPERBOT_BOT_ID || undefined);
    const conversation = await client.createConversation(bot.id, undefined, { reuseExisting: true });
    shutdown.signal.throwIfAborted();
    publishPersonalSession({ baseUrl, token, botId: bot.id, conversationId: conversation.id });
    console.log(`Hyperbot personal Bot ready at ${baseUrl}`);

    const port = new URL(workerUrl).port;
    const baseExited = new AbortController();
    const serverExited = server.exited.then((status) => {
      const error = new Error(`Hyperbot server exited (${status}).`);
      baseExited.abort(error);
      return { service: "server", error };
    });
    const mayRecover = AbortSignal.any([shutdown.signal, baseExited.signal]);
    while (!shutdown.signal.aborted) {
      const event = await Promise.race([stopped, serverExited,
        worker.exited.then((status) => ({ service: "worker", status }))]);
      if (event.service === "shutdown" || shutdown.signal.aborted) break;
      if (event.service === "server") throw event.error;
      if (performance.now() - workerReadyAt >= 60_000) recoveries = 0;
      if (recoveries >= 3) throw new Error(`Worker exited repeatedly (${event.status}).`);
      recoveries += 1;
      await startReadyWorker(port, mayRecover);
      console.log("Hyperbot Worker recovered.");
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    try { rmSync(personalSessionPath(), { force: true }); }
    finally {
      if (await stop(server, 30_000) === "SIGKILL") {
        console.error("Hyperbot server did not shut down cleanly. You can inspect interrupted tasks and saved results after restarting.");
        process.exitCode = 1;
      }
      await stop(worker);
      await stop(migration);
      process.off("SIGINT", close);
      process.off("SIGTERM", close);
      unlock();
    }
  }
}

try { await serve(); }
catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
