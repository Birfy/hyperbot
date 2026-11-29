import { dirname, join } from "node:path";
import { activatePlugins, agentServices, automationServices, platformServices } from "@hyperbot/core";
import { createApi } from "./api.js";
import { WorkerRuntime } from "./runtime.js";
import { Store } from "./store.js";
import { FileArtifactStore, MemoryArtifactStore } from "./tools.js";
import { dataFile, lockDataDirectory, requireRestoredDirectory } from "./data-directory.js";
import { loadServerExtensions } from "./server-extension.js";
import { openServerStorage } from "./data-storage.js";
import { agentPlugins } from "./agent-plugins.js";
import { automationPlugins } from "./automation-plugins.js";
import { platformPlugins } from "./platform-plugins.js";
import { loadProfile } from "./profile.js";
import { openIntegrations } from "./server-integrations.js";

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
const configuredPath = process.env.HYPERBOT_DB ?? "data/hyperbot.sqlite";
const path = configuredPath === ":memory:" ? configuredPath : dataFile(configuredPath);
const { features, extensions } = await loadProfile();
const { components: extension, modules, computerBackendRevision, toolProviderBindings, plugins } =
  await loadServerExtensions(process.env, extensions);
const unlock = path === ":memory:" ? undefined : lockDataDirectory(dirname(path));
if (unlock) requireRestoredDirectory(dirname(path));
const store = new Store(path, features, extension?.resultPublisher, extension);
const storage = openServerStorage(path, extension, features.enabled("bot-memory"));
function closeStorage() {
  try { storage.close(); } finally { unlock?.(); }
}
function closeUnstartedServer() {
  try { store.close(); } finally { closeStorage(); }
}
if (process.argv.includes("--migrate-only")) {
  closeUnstartedServer();
  process.exit(0);
}
const artifacts = storage.artifacts ?? (path === ":memory:" ? new MemoryArtifactStore() : new FileArtifactStore(join(dirname(path), "artifacts")));
const watchParent = process.env.HYPERBOT_STOP_WITH_PARENT === "1";
const builtins = [
  ...agentPlugins(() => new WorkerRuntime(workerUrl, workerToken), extension,
    !storage.memories || typeof storage.memories.captureMemories === "function"),
  ...platformPlugins(process.env, features, extension, computerBackendRevision, [apiToken, workerToken]),
  ...automationPlugins(store, extension),
];
const composition = new Map(builtins.map((plugin) => [plugin.id, plugin]));
const disabledServices = new Set([
  ...(!features.enabled("desktop-cua") ? [platformServices.computerBackend.id] : []),
  ...(!features.enabled("app-connections") ? [platformServices.connectorTransport.id] : []),
  ...(!features.enabled("schedules") ? [automationServices.scheduleCandidates.id, automationServices.schedulePoller.id] : []),
  ...(!features.enabled("webhooks") ? [automationServices.nativeWebhookIngress.id, automationServices.webhookIngress.id] : []),
]);
for (const plugin of plugins.values()) {
  if (plugin.provides?.some(({ id }) => disabledServices.has(id))) continue;
  composition.set(plugin.id, plugin);
}
const required = [
  ...Object.values(agentServices),
  ...(features.enabled("schedules") ? [automationServices.schedulePoller] : []),
  ...(features.enabled("webhooks") ? [automationServices.webhookIngress] : []),
];
const host = await activatePlugins([...composition.values()], required).catch((error: unknown) => {
  closeUnstartedServer();
  throw error;
});
let app: ReturnType<typeof createApi>;
try {
  const { computers, connector } = await openIntegrations(store, host, plugins, process.env);
  app = createApi({
    store, memories: storage.memories ?? store, token: apiToken, runtime: host.require(agentServices.runtime),
    modelCatalog: host.require(agentServices.models),
    memoryCapture: host.require(agentServices.memoryCapture) ?? undefined,
    compressor: host.require(agentServices.context),
    retriever: host.require(agentServices.memoryRecall),
    artifacts, connector, computers, identity: extension?.identity, webhookIngress: host.get(automationServices.webhookIngress),
    attachmentTextReader: extension.attachmentTextReader,
    localTools: extension?.localTools, toolProviders: extension?.toolProviders, scopedToolProviders: extension?.scopedToolProviders,
    toolProviderBindings,
    scheduleSource: host.get(automationServices.schedulePoller),
    maxActiveRuns: Number(process.env.HYPERBOT_MAX_ACTIVE_RUNS ?? 2),
    shutdownDrainMs: watchParent ? 25_000 : undefined,
    contextTokenBudget: Number(process.env.HYPERBOT_CONTEXT_TOKEN_BUDGET ?? 12_000),
    persistentAgent: (process.env.HYPERBOT_PERSISTENT_AGENT ?? "1") === "1",
    logger: { level: process.env.HYPERBOT_LOG_LEVEL || "info" },
  });
} catch (error) {
  try { await host.close(); } finally { closeUnstartedServer(); }
  throw error;
}
app.addHook("onClose", async () => {
  try { await host.close(); }
  finally { closeStorage(); }
});

let closing = false;
const stop = () => {
  if (closing) return;
  closing = true;
  if (watchParent) process.stdin.pause();
  void app.close().catch(() => { process.exitCode = 1; });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.HYPERBOT_PORT ?? 8701) });
  if (watchParent) process.stdin.once("end", stop).resume();
  for (const [id, version] of modules) console.log(`Hyperbot server extension ${id} ${version}`);
  console.log(`Hyperbot API listening at ${address}`);
} catch (error) {
  await app.close();
  throw error;
}
