import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { launch, ready, stop } from "../apps/server/dist/child-services.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { lockFile } from "../packages/persistence/dist/data-directory.js";
import { openFullLocalBot } from "./full-local-profile.mjs";
import { personalDirectory, personalSessionPath, publishPersonalSession } from "./personal-local.mjs";

if (existsSync(".env")) process.loadEnvFile();
process.umask(0o077);

const defaultProfile = resolve("examples/full-local.profile.json");

function fullDirectory() {
  return resolve(process.env.HYPERBOT_FULL_DIR || process.env.HYPERBOT_PERSONAL_DIR || "data/full-local");
}

async function ensureChatCredential(client, sessionDir) {
  if (process.env.HYPERBOT_CHAT_CREDENTIAL && process.env.HYPERBOT_CHAT_ACCESS_KEY
      && process.env.HYPERBOT_CHAT_ACCESS_KEY.length >= 24) {
    return {
      credential: process.env.HYPERBOT_CHAT_CREDENTIAL,
      accessKey: process.env.HYPERBOT_CHAT_ACCESS_KEY,
      generated: false,
    };
  }
  const path = join(sessionDir, "chat-access.json");
  if (existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, "utf8"));
      if (typeof saved?.credential === "string" && typeof saved?.accessKey === "string"
          && saved.accessKey.length >= 24) {
        return { credential: saved.credential, accessKey: saved.accessKey, generated: false, path };
      }
    } catch { /* recreate below */ }
  }
  const user = await client.createUser("Local operator");
  const app = await client.createApplication("Local Chat", ["bots", "groups", "computers", "connections"]);
  const credential = await client.issueAppCredential(app.id, user.id);
  const accessKey = randomBytes(24).toString("base64url");
  writeFileSync(path, JSON.stringify({ credential, accessKey }, null, 2), { mode: 0o600 });
  return { credential, accessKey, generated: true, path };
}

async function serve() {
  if (!process.env.HYPERBOT_PROFILE) process.env.HYPERBOT_PROFILE = defaultProfile;
  process.env.HYPERBOT_PERSONAL_DIR = fullDirectory();
  const directory = fullDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const unlock = lockFile(join(directory, ".full-local-launcher.sqlite"), "This full local Hyperbot is already running.");
  const shutdown = new AbortController();
  const close = () => shutdown.abort();
  const stopped = new Promise((resolve) => shutdown.signal.addEventListener("abort", () => resolve({ service: "shutdown" }), { once: true }));
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  let migration;
  let worker;
  let server;
  let chat;
  try {
    rmSync(personalSessionPath(), { force: true });
    const token = process.env.HYPERBOT_API_TOKEN && process.env.HYPERBOT_API_TOKEN.length >= 24
      ? process.env.HYPERBOT_API_TOKEN
      : randomBytes(32).toString("hex");
    const workerToken = process.env.HYPERBOT_WORKER_TOKEN && process.env.HYPERBOT_WORKER_TOKEN.length >= 24
      ? process.env.HYPERBOT_WORKER_TOKEN
      : randomBytes(32).toString("hex");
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
      HYPERBOT_PORT: process.env.HYPERBOT_PORT || "0",
      HYPERBOT_DB: join(directory, "hyperbot.sqlite"),
      HYPERBOT_API_TOKEN: token,
      HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_MODEL_KEY: "",
      HYPERBOT_MAX_ACTIVE_RUNS: process.env.HYPERBOT_MAX_ACTIVE_RUNS || "2",
      HYPERBOT_PROFILE: process.env.HYPERBOT_PROFILE,
    };
    migration = launch(process.execPath, serverFile, { ...serverEnv, HYPERBOT_WORKER_URL: "http://127.0.0.1:8702" }, ["--migrate-only"]);
    const migrationStatus = await Promise.race([migration.exited, stopped]);
    shutdown.signal.throwIfAborted();
    if (migrationStatus !== 0) throw new Error(`Hyperbot database migration failed (${migrationStatus}).`);
    const workerUrl = await startReadyWorker("0", shutdown.signal);
    server = launch(process.execPath, serverFile, { ...serverEnv, HYPERBOT_WORKER_URL: workerUrl });
    const baseUrl = await ready(server, "Hyperbot API", shutdown.signal);
    const client = new HyperbotClient(baseUrl, token);
    const bot = await openFullLocalBot(client, process.env.HYPERBOT_BOT_ID || undefined);
    const conversation = await client.createConversation(bot.id, undefined, { reuseExisting: true });
    const tools = (await client.listBotTools(bot.id)).filter((tool) => tool.enabled).map((tool) => tool.name);
    shutdown.signal.throwIfAborted();

    const chatCreds = await ensureChatCredential(client, directory);
    const chatMain = "apps/chat/dist/main.js";
    if (!existsSync(chatMain)) {
      throw new Error("Chat is not built. Run pnpm build && pnpm build:chat first.");
    }
    chat = launch(process.execPath, chatMain, {
      HYPERBOT_API_URL: baseUrl,
      HYPERBOT_CHAT_CREDENTIAL: chatCreds.credential,
      HYPERBOT_CHAT_ACCESS_KEY: chatCreds.accessKey,
      HYPERBOT_CHAT_PORT: process.env.HYPERBOT_CHAT_PORT || "8710",
    });
    const chatUrl = await ready(chat, "Hyperbot Chat", shutdown.signal);

    publishPersonalSession({
      baseUrl, token, botId: bot.id, conversationId: conversation.id,
      chatUrl, chatAccessKey: chatCreds.accessKey,
    });

    console.log(`Hyperbot full local ready at ${baseUrl}`);
    console.log(`Chat UI: ${chatUrl}`);
    if (chatCreds.generated) {
      console.log(`Chat access key (sign-in): ${chatCreds.accessKey}`);
      console.log(`Saved under ${chatCreds.path}`);
    }
    console.log(`Bot tools enabled: ${tools.join(", ") || "(none)"}`);
    console.log("Plugins: web search + webpage fetch, PowerPoint; Computer Shell when a desktop is configured.");
    console.log("Sandbox: local_bash (OS-confined host commands) is on; Docker sandbox tools also load when image hyperbot-sandbox:python3.12 is present.");
    console.log("Desktop: set HYPERBOT_DESKTOP_IMAGE for persistent Bot computers (enables computer_shell).");
    console.log("Connected apps: set HYPERBOT_COMPOSIO_API_KEY for Composio.");

    const port = new URL(workerUrl).port;
    const baseExited = new AbortController();
    const serverExited = server.exited.then((status) => {
      const error = new Error(`Hyperbot server exited (${status}).`);
      baseExited.abort(error);
      return { service: "server", error };
    });
    const chatExited = chat.exited.then((status) => {
      const error = new Error(`Hyperbot Chat exited (${status}).`);
      baseExited.abort(error);
      return { service: "chat", error };
    });
    const mayRecover = AbortSignal.any([shutdown.signal, baseExited.signal]);
    while (!shutdown.signal.aborted) {
      const event = await Promise.race([stopped, serverExited, chatExited,
        worker.exited.then((status) => ({ service: "worker", status }))]);
      if (event.service === "shutdown" || shutdown.signal.aborted) break;
      if (event.service === "server" || event.service === "chat") throw event.error;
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
      await stop(chat);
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
