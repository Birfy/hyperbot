import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { launch, ready, stop } from "../apps/server/dist/child-services.js";
import { setTimeout as sleep } from "node:timers/promises";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { lockFile } from "../packages/persistence/dist/data-directory.js";
import { openPersonalBot } from "./personal-profile.mjs";
import { personalDirectory, personalSessionPath, publishPersonalSession } from "./personal-local.mjs";

if (existsSync(".env")) process.loadEnvFile();
process.umask(0o077);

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
