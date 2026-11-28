import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { KeywordMemories, RecentTurns } from "@hyperbot/core";
import { createApi } from "./api.js";
import { WorkerRuntime } from "./runtime.js";
import { Store } from "./store.js";
import { FileArtifactStore, MemoryArtifactStore } from "./tools.js";

process.umask(0o077);

function secret(name: string): string {
  const value = process.env[name];
  if (!value || !/^[\x21-\x7e]{24,}$/.test(value)) throw new Error(`${name} requires at least 24 printable characters`);
  return value;
}

const apiToken = secret("HYPERBOT_API_TOKEN");
const workerToken = secret("HYPERBOT_WORKER_TOKEN");
if (apiToken === workerToken) throw new Error("Public API and worker credentials must differ");
const workerUrl = new URL(process.env.HYPERBOT_WORKER_URL ?? "http://127.0.0.1:8702");
if (workerUrl.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(workerUrl.hostname)
  || workerUrl.username || workerUrl.password) {
  throw new Error("HYPERBOT_WORKER_URL must be a loopback HTTP URL without credentials");
}
const path = process.env.HYPERBOT_DB ?? "data/hyperbot.sqlite";
if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
const store = new Store(path);
const artifacts = path === ":memory:" ? new MemoryArtifactStore() : new FileArtifactStore(join(dirname(path), "artifacts"));
const app = createApi({
  store, memories: store, token: apiToken, runtime: new WorkerRuntime(workerUrl, workerToken),
  compressor: new RecentTurns(), retriever: new KeywordMemories(), artifacts,
});

const stop = () => { void app.close().catch(() => { process.exitCode = 1; }); };
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.HYPERBOT_PORT ?? 8701) });
  console.log(`Hyperbot API listening at ${address}`);
} catch (error) {
  await app.close();
  throw error;
}
