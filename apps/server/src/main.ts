import { persistenceServices, sqliteConversationSchedules, sqlitePlugin, sqliteScheduleCandidates, sqliteScheduleDispatch, sqliteStatePlugins } from "@hyperbot/persistence";
import { activatePlugins } from "@hyperbot/runtime";
import { localEventTransportPlugin } from "@hyperbot/events";
import { accessServices, agentServices, automationServices, groupServices, platformServices, steeringServices, storageServices, toolServices } from "@hyperbot/core";
import { httpPlugin, httpServices, type createApi } from "@hyperbot/http";
import { agentStateChannelPlugin, builtinToolPlugins, executionPlugin, executionServices, executionToolServices,
  memoryCaptureRunnerPlugin, runHooksFromPlugins, toolsFromPlugins } from "@hyperbot/execution";
import { computerManagerPlugin, computerServices } from "@hyperbot/execution/computers";
import type { ConnectorGateway } from "@hyperbot/composio/gateway";
import type { PluginService } from "@hyperbot/runtime";
import { agentPlugins, WorkerRuntime } from "@hyperbot/agent-core";
import { loadServerExtensions } from "./server-extension.js";
import { platformPlugins } from "./platform-plugins.js";
import { loadProfile } from "./profile.js";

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
const { features, extensions } = await loadProfile();
const { modules, plugins } = await loadServerExtensions(extensions);
const migrateOnly = process.argv.includes("--migrate-only");
const watchParent = process.env.HYPERBOT_STOP_WITH_PARENT === "1";
const builtins = [...sqliteStatePlugins, sqlitePlugin(configuredPath, features)];
const replaceable = migrateOnly ? [] : builtinToolPlugins(features);
const external = new Set(plugins.keys());
const connectorGatewayId = "connector-gateway";
let connectorGateway: PluginService<ConnectorGateway | null> | undefined;
if (!migrateOnly) {
  builtins.push(...agentPlugins(() => new WorkerRuntime(workerUrl, workerToken)),
    ...platformPlugins(process.env, features, [apiToken, workerToken]));
  replaceable.push(localEventTransportPlugin, agentStateChannelPlugin, executionPlugin, httpPlugin);
  if (features.enabled("desktop-cua")) replaceable.push(computerManagerPlugin({ external,
    maxActive: Number(process.env.HYPERBOT_DESKTOP_LIMIT || 2), idleMs: Number(process.env.HYPERBOT_DESKTOP_IDLE_MS || 600_000) }));
  if (features.enabled("app-connections") && (process.env.HYPERBOT_COMPOSIO_TOOLKITS || process.env.HYPERBOT_COMPOSIO_API_KEY
    || [...plugins.values()].some(({ provides }) => provides?.some(({ id }) => id === platformServices.connectorTransport.id || id === connectorGatewayId)))) {
    const { connectorServices, composioGatewayPlugin } = await import("@hyperbot/composio/gateway");
    connectorGateway = connectorServices.gateway;
    replaceable.push(composioGatewayPlugin({ policy: process.env.HYPERBOT_COMPOSIO_TOOLKITS, publicUrl: process.env.HYPERBOT_PUBLIC_URL,
      webhookSecret: process.env.HYPERBOT_COMPOSIO_WEBHOOK_SECRET, configured: !!process.env.HYPERBOT_COMPOSIO_API_KEY, external }));
  }
  if (features.enabled("bot-memory")) replaceable.push(memoryCaptureRunnerPlugin);
  const schedules = features.enabled("schedules");
  const webhooks = features.enabled("webhooks");
  if (schedules || webhooks) {
    const { automationPlugins, scheduleRunnerPlugin } = await import("@hyperbot/automation");
    builtins.push(...automationPlugins({ schedules, webhooks }));
    if (schedules) replaceable.push(scheduleRunnerPlugin, sqliteScheduleDispatch);
  }
  if (schedules) builtins.push(sqliteScheduleCandidates, sqliteConversationSchedules);
  builtins.push(...replaceable);
}
const composition = new Map(builtins.map((plugin) => [plugin.id, plugin]));
const disabledServices = new Set([
  ...(!features.enabled("local-tools") ? [toolServices.local.id, toolServices.attachmentReader.id] : []),
  ...(!features.enabled("bot-memory") ? [storageServices.memoryAdapter.id, toolServices.memory.id, executionServices.memoryCaptureRunner.id] : []),
  ...(!features.enabled("group-chat") ? [groupServices.router.id, groupServices.publisher.id] : []),
  ...(!features.enabled("bot-handoff") ? [groupServices.handoff.id, toolServices.handoff.id] : []),
  ...(!features.enabled("desktop-cua") ? [executionToolServices.desktop.id, computerServices.manager.id] : []),
  ...(!features.enabled("desktop-cua") || process.env.HYPERBOT_DESKTOP_SOCKET ? [platformServices.computerBackend.id] : []),
  ...(!features.enabled("app-connections") ? [platformServices.connectorTransport.id, connectorGatewayId] : []),
  ...(!features.enabled("schedules")
    ? [automationServices.scheduleCandidates.id, automationServices.schedulePoller.id, automationServices.scheduleDispatch.id,
      automationServices.scheduleRunner.id, automationServices.conversationSchedules.id] : []),
  ...(!features.enabled("webhooks") ? [automationServices.nativeWebhookIngress.id, automationServices.webhookIngress.id] : []),
]);
for (const plugin of plugins.values()) {
  if (plugin.provides?.some(({ id }) => disabledServices.has(id))) continue;
  if (!features.enabled("local-tools") && plugin.contributes?.some(({ id }) =>
    id === toolServices.registered.id || id === toolServices.scoped.id)) continue;
  for (const provider of replaceable) {
    if (composition.get(provider.id) === provider && plugin.provides?.some(({ id }) => id === provider.provides?.[0]?.id)) {
      composition.delete(provider.id);
    }
  }
  composition.set(plugin.id, plugin);
}
const storage = Object.values(persistenceServices);
if (migrateOnly) {
  const maintenance = await activatePlugins([...composition.values()], storage, "required");
  await maintenance.close();
  process.exit(0);
}
const required = [
  ...storage, httpServices.api, executionServices.agentStateChannel, ...Object.values(agentServices),
  ...(features.enabled("schedules") ? [automationServices.scheduleRunner] : []),
  ...(features.enabled("webhooks") ? [automationServices.webhookIngress] : []),
];
const host = await activatePlugins([...composition.values()], required);
let app: ReturnType<typeof createApi>;
try {
  const store = host.require(persistenceServices.store);
  const memories = host.require(persistenceServices.memories);
  const artifacts = host.require(persistenceServices.artifacts);
  const computers = host.get(computerServices.manager) ?? undefined;
  if (computers && !computers.available) console.warn("Desktop backend was unavailable during startup");
  const connector = connectorGateway ? host.get(connectorGateway) ?? undefined : undefined;
  function externalBinding(service: PluginService<unknown> | undefined): string | undefined {
    const owner = service && host.provider(service);
    return owner && external.has(owner.id) ? JSON.stringify([service.id, owner.id, owner.version]) : undefined;
  }
  app = host.require(httpServices.api)({
    store, closeStoreOnClose: false, memories, token: apiToken, runtime: host.require(agentServices.runtime),
    agentStateChannel: host.require(executionServices.agentStateChannel),
    modelCatalog: host.require(agentServices.models),
    memoryCaptureRunner: host.get(executionServices.memoryCaptureRunner) ?? null,
    compressor: host.require(agentServices.context),
    retriever: host.require(agentServices.memoryRecall),
    artifacts, connector, computers, identity: host.get(accessServices.identity), webhookIngress: host.get(automationServices.webhookIngress),
    ...toolsFromPlugins(host, { profile: true }),
    connectorToolBinding: externalBinding(connectorGateway), desktopManagerBinding: externalBinding(computerServices.manager),
    resolveRunHooks: runHooksFromPlugins(host),
    steeringPolicy: host.get(steeringServices.policy),
    scheduleRunner: host.get(automationServices.scheduleRunner),
    maxActiveRuns: Number(process.env.HYPERBOT_MAX_ACTIVE_RUNS ?? 2),
    shutdownDrainMs: watchParent ? 25_000 : undefined,
    logger: { level: process.env.HYPERBOT_LOG_LEVEL || "info" },
  });
} catch (error) {
  await host.close();
  throw error;
}
app.addHook("onClose", () => host.close());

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
