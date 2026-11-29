import { dirname, join } from "node:path";
import { agentServices, type ComputerBackend } from "@hyperbot/core";
import { createApi } from "./api.js";
import { WorkerRuntime } from "./runtime.js";
import { Store } from "./store.js";
import { FileArtifactStore, MemoryArtifactStore } from "./tools.js";
import { ComposioProvider, ComposioSdkTransport, readConnectorPolicy } from "./composio.js";
import { ComputerManager } from "./computers.js";
import { DockerComputerBackend } from "./docker-computer.js";
import { FeatureSwitches } from "./features.js";
import { dataFile, lockDataDirectory, requireRestoredDirectory } from "./data-directory.js";
import { configureScheduleSource, loadServerExtensions } from "./server-extension.js";
import { openServerStorage } from "./data-storage.js";
import { RemoteComputerBackend } from "./remote-computer.js";
import { desktopToken } from "./desktop-wire.js";
import { activateAgentPlugins } from "./agent-plugins.js";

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
const features = new FeatureSwitches(process.env.HYPERBOT_DISABLED_FEATURES);
const { components: extension, modules, computerBackendRevision, toolProviderBindings, plugins } = await loadServerExtensions();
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
const desktopImage = process.env.HYPERBOT_DESKTOP_IMAGE;
const desktopSocket = process.env.HYPERBOT_DESKTOP_SOCKET;
let computers: ComputerManager | undefined;
if (features.enabled("desktop-cua")) {
  let backend: ComputerBackend | undefined = extension?.computerBackend;
  if (desktopSocket) {
    const hostToken = desktopToken(process.env.HYPERBOT_DESKTOP_TOKEN);
    if (hostToken === apiToken || hostToken === workerToken) {
      throw new Error("Desktop host credentials must differ from public API and worker credentials");
    }
    backend = new RemoteComputerBackend(desktopSocket, hostToken);
  } else if (!backend && desktopImage) {
    backend = new DockerComputerBackend(desktopImage, process.env.HYPERBOT_DOCKER_COMMAND || "docker");
  }
  if (backend) computers = new ComputerManager(store, backend, Number(process.env.HYPERBOT_DESKTOP_LIMIT || 2),
    Number(process.env.HYPERBOT_DESKTOP_IDLE_MS || 600_000), Date.now, desktopSocket ? undefined : computerBackendRevision);
}
const composioKey = process.env.HYPERBOT_COMPOSIO_API_KEY;
const policy = process.env.HYPERBOT_COMPOSIO_TOOLKITS;
let connector: ComposioProvider | undefined;
if (features.enabled("app-connections") && (composioKey || policy || extension.connectorTransport)) {
  const address = process.env.HYPERBOT_PUBLIC_URL;
  if (!policy || !address || (!extension.connectorTransport && !composioKey)) {
    throw new Error("Configure the toolkit policy, Hyperbot public URL and either a connector transport or the Composio API key");
  }
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password) {
    throw new Error("Hyperbot public URL for Composio must use HTTPS outside loopback");
  }
  const transport = extension.connectorTransport ?? new ComposioSdkTransport(composioKey!);
  connector = new ComposioProvider(store, transport, readConnectorPolicy(policy), url,
    process.env.HYPERBOT_COMPOSIO_WEBHOOK_SECRET);
}
const watchParent = process.env.HYPERBOT_STOP_WITH_PARENT === "1";
const agentPlugins = await activateAgentPlugins(() => new WorkerRuntime(workerUrl, workerToken), extension, plugins,
  !storage.memories || typeof storage.memories.captureMemories === "function").catch((error: unknown) => {
  closeUnstartedServer();
  throw error;
});
let app: ReturnType<typeof createApi>;
try {
  app = createApi({
    store, memories: storage.memories ?? store, token: apiToken, runtime: agentPlugins.require(agentServices.runtime),
    modelCatalog: agentPlugins.require(agentServices.models),
    memoryCapture: agentPlugins.require(agentServices.memoryCapture) ?? undefined,
    compressor: agentPlugins.require(agentServices.context),
    retriever: agentPlugins.require(agentServices.memoryRecall),
    artifacts, connector, computers, identity: extension?.identity, webhookIngress: extension?.webhookIngress,
    attachmentTextReader: extension.attachmentTextReader,
    localTools: extension?.localTools, toolProviders: extension?.toolProviders, scopedToolProviders: extension?.scopedToolProviders,
    toolProviderBindings,
    scheduleSource: features.enabled("schedules") ? configureScheduleSource(extension, store.schedules) : undefined,
    maxActiveRuns: Number(process.env.HYPERBOT_MAX_ACTIVE_RUNS ?? 2),
    shutdownDrainMs: watchParent ? 25_000 : undefined,
    contextTokenBudget: Number(process.env.HYPERBOT_CONTEXT_TOKEN_BUDGET ?? 12_000),
    persistentAgent: (process.env.HYPERBOT_PERSISTENT_AGENT ?? "1") === "1",
    logger: { level: process.env.HYPERBOT_LOG_LEVEL || "info" },
  });
} catch (error) {
  try { await agentPlugins.close(); } finally { closeUnstartedServer(); }
  throw error;
}
app.addHook("onClose", async () => {
  try { await agentPlugins.close(); }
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
