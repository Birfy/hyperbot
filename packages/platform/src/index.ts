import { agentPlugins, nativeAttachmentReaderPlugin, nativeReplyPacingPlugin, replyPacing, nativeWindowTokens, nativeFinalization, nativeToolIterations, WorkerRuntime } from "@hyperbot/agent-core";
import { accessServices, agentServices, automationServices, groupServices, hostExecutionProfiles, platformServices,
  steeringServices, storageServices, toolServices } from "@hyperbot/core";
import { localEventTransportPlugin } from "@hyperbot/events";
import { agentStateChannelPlugin, builtinToolPlugins, createExecutionSession, executionPlugin, executionServices,
  executionToolServices, memoryCaptureRunnerPlugin, runHooksFromPlugins, toolsFromPlugins,
  type ExecutionReports, type ExecutionSessionOptions } from "@hyperbot/execution";
import { computerManagerPlugin, computerServices } from "@hyperbot/execution/computers";
import { connectorServices, defaultGroupRouterPlugin, persistenceServices, runtimePersistencePlugin, sqliteConversationSchedules, sqliteRuntimeStorePlugin, sqliteScheduleCandidates,
  sqliteScheduleDispatch, sqliteStatePlugins } from "@hyperbot/persistence";
import { activatePlugins, type HyperbotPlugin, type PluginService } from "@hyperbot/runtime";
import { sessionSearchPlugin } from "@hyperbot/session-search";
import { skillCatalogPlugin, skillSources, type SkillSource } from "@hyperbot/skills";
import { subagentsPlugin } from "@hyperbot/subagents";
import { defaultSteeringPlugin } from "@hyperbot/steering";
import { platformPlugins } from "./platform-plugins.js";
import { loadProfile } from "./profile.js";
import { loadServerExtensions } from "./server-extension.js";

export { computerBackendPlugin } from "./platform-plugins.js";
export { loadProfile } from "./profile.js";
export { loadServerExtension, loadServerExtensions } from "./server-extension.js";

interface ProfileConfiguration {
  database: string;
  profile?: string;
  env?: NodeJS.ProcessEnv;
  plugins?: readonly HyperbotPlugin[];
}

export interface HyperbotProfileOptions extends ProfileConfiguration {
  worker: { url: URL | string; token: string };
  reservedCredentials?: readonly string[];
  adapterPlugins?: readonly HyperbotPlugin[];
  maxActiveRuns?: number;
  shutdownDrainMs?: number;
}

function hasSandboxPackage(): boolean {
  try {
    import.meta.resolve("@hyperbot/sandbox");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") return false;
    throw error;
  }
}

async function assemble({ database, profile, env = {}, plugins: additional = [] }: ProfileConfiguration, run?: HyperbotProfileOptions) {
  const { features, extensions } = await loadProfile({ HYPERBOT_PROFILE: profile ?? env.HYPERBOT_PROFILE });
  const { modules, plugins } = await loadServerExtensions(extensions);
  for (const plugin of additional) {
    if (plugins.has(plugin.id)) throw new Error(`Duplicate profile plugin: ${plugin.id}`);
    plugins.set(plugin.id, plugin);
  }
  const builtins = [...sqliteStatePlugins, runtimePersistencePlugin(database, features)];
  const sources: SkillSource[] = [];
  const replaceable = run ? builtinToolPlugins(features) : [];
  const external = new Set(plugins.keys());
  const { gateway: connectorGateway } = connectorServices;
  if (run) {
    const workerUrl = URL.parse(run.worker.url);
    if (!workerUrl || workerUrl.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(workerUrl.hostname)
      || workerUrl.username || workerUrl.password) throw new Error("HYPERBOT_WORKER_URL must be a loopback HTTP URL without credentials");
    builtins.push(...agentPlugins(() => new WorkerRuntime(workerUrl, run.worker.token)));
    replaceable.push(nativeReplyPacingPlugin);
    if (features.enabled("local-tools")) {
      replaceable.push(skillCatalogPlugin(sources));
      if (features.enabled("context-history") && features.enabled("session-search")) replaceable.push(sessionSearchPlugin);
    }
    if (features.enabled("local-tools") && features.enabled("subagents")) replaceable.push(subagentsPlugin);
    if (features.enabled("run-steering")) replaceable.push(defaultSteeringPlugin);
    if (features.enabled("group-chat")) replaceable.push(defaultGroupRouterPlugin);
    if (features.enabled("local-tools")) replaceable.push(nativeAttachmentReaderPlugin());
    replaceable.push(...platformPlugins(env, features, [run.worker.token, ...(run.reservedCredentials ?? [])], database),
      localEventTransportPlugin, agentStateChannelPlugin, executionPlugin, ...(run.adapterPlugins ?? []));
    if (features.enabled("desktop-cua")) replaceable.push(computerManagerPlugin({ external,
      maxActive: Number(env.HYPERBOT_DESKTOP_LIMIT || 2), idleMs: Number(env.HYPERBOT_DESKTOP_IDLE_MS || 600_000) }));
    const provides = (service: PluginService<unknown>) =>
      [...plugins.values()].some((plugin) => plugin.provides?.some(({ id }) => id === service.id));
    if (features.enabled("local-tools") && hasSandboxPackage()) {
      const {
        dockerPythonSandboxPlugin, hasDefaultSandboxImage, localBashToolsPlugin,
        sandboxRunnerService, sandboxToolsPlugin,
      } = await import("@hyperbot/sandbox");
      if (!external.has("local-bash-tools")) {
        replaceable.push(localBashToolsPlugin({ env }));
      }
      if (!external.has("task-sandbox-tools")) {
        if (provides(sandboxRunnerService)) replaceable.push(sandboxToolsPlugin({ defaultReadTools: true }));
        else if (await hasDefaultSandboxImage(env.HYPERBOT_DOCKER_COMMAND)) {
          replaceable.push(dockerPythonSandboxPlugin({ cli: env.HYPERBOT_DOCKER_COMMAND }),
            sandboxToolsPlugin({ defaultReadTools: true }));
        }
      }
    }
    if (features.enabled("app-connections") && !provides(connectorGateway)
      && (env.HYPERBOT_COMPOSIO_TOOLKITS || env.HYPERBOT_COMPOSIO_API_KEY || provides(platformServices.connectorTransport))) {
      const { composioGatewayPlugin } = await import("@hyperbot/composio/gateway");
      replaceable.push(composioGatewayPlugin({ policy: env.HYPERBOT_COMPOSIO_TOOLKITS,
        publicUrl: env.HYPERBOT_PUBLIC_URL || `http://127.0.0.1:${env.HYPERBOT_PORT || 8701}`,
        webhookSecret: env.HYPERBOT_COMPOSIO_WEBHOOK_SECRET, configured: !!env.HYPERBOT_COMPOSIO_API_KEY, external }));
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
  replaceable.push(sqliteRuntimeStorePlugin);
  const composition = new Map(builtins.map((plugin) => [plugin.id, plugin]));
  const disabledServices = new Set([
    ...(!features.enabled("run-steering") ? [steeringServices.policy.id] : []),
    ...(!features.enabled("local-tools") ? [toolServices.local.id, toolServices.attachmentReader.id] : []),
    ...(!features.enabled("bot-memory") ? [storageServices.memoryAdapter.id, toolServices.memory.id, executionServices.memoryCaptureRunner.id] : []),
    ...(!features.enabled("group-chat") ? [groupServices.router.id, groupServices.team.id, groupServices.publisher.id] : []),
    ...(!features.enabled("bot-handoff") ? [groupServices.handoff.id, toolServices.handoff.id] : []),
    ...(!features.enabled("desktop-cua") ? [executionToolServices.desktop.id, computerServices.manager.id] : []),
    ...(!features.enabled("desktop-cua") || env.HYPERBOT_DESKTOP_SOCKET ? [platformServices.computerBackend.id] : []),
    ...(!features.enabled("app-connections") ? [platformServices.connectorTransport.id, connectorGateway.id] : []),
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
  const required = [
    ...Object.values(persistenceServices),
    ...(run ? [executionServices.queue, executionServices.agentStateChannel, ...Object.values(agentServices),
      ...(features.enabled("schedules") ? [automationServices.scheduleRunner] : []),
      ...(features.enabled("webhooks") ? [automationServices.webhookIngress] : [])] : []),
  ];
  const host = await activatePlugins([...composition.values()], required, run ? "all" : "required");
  sources.push(...host.collect(skillSources).map(({ value }) => value));
  return { host, connectorGateway, external, modules };
}

export async function migrateHyperbotProfile(options: ProfileConfiguration): Promise<void> {
  const { host } = await assemble(options);
  await host.close();
}

/** Resolve the shared profile services before attaching an application transport. */
export async function activateHyperbotProfile(options: HyperbotProfileOptions) {
  const { host, connectorGateway, external, modules } = await assemble(options, options);
  try {
    const store = host.require(persistenceServices.store);
    const memories = host.require(persistenceServices.memories);
    const artifacts = host.require(persistenceServices.artifacts);
    const computers = host.get(computerServices.manager) ?? undefined;
    const connector = host.get(connectorGateway) ?? undefined;
    function externalBinding(service: PluginService<unknown>): string | undefined {
      const owner = host.provider(service);
      return owner && external.has(owner.id) ? JSON.stringify([service.id, owner.id, owner.version]) : undefined;
    }
    const execution = {
      store, memories, artifacts, runtime: host.require(agentServices.runtime),
      queueFactory: host.require(executionServices.queue),
      replyPacing: host.get(replyPacing),
      nativeWindowTokens: host.get(nativeWindowTokens),
      nativeFinalization: host.get(nativeFinalization),
      nativeToolIterations: host.get(nativeToolIterations),
      agentStateChannel: host.require(executionServices.agentStateChannel),
      memoryCaptureRunner: host.get(executionServices.memoryCaptureRunner) ?? null,
      compressor: host.require(agentServices.context),
      retriever: host.require(agentServices.memoryRecall),
      computers, connector,
      ...toolsFromPlugins(host, { profile: true }),
      connectorToolBinding: externalBinding(connectorGateway),
      desktopManagerBinding: externalBinding(computerServices.manager),
      resolveRunHooks: runHooksFromPlugins(host),
      steeringPolicy: host.get(steeringServices.policy),
      scheduleRunner: host.get(automationServices.scheduleRunner),
      maxActiveRuns: options.maxActiveRuns,
      shutdownDrainMs: options.shutdownDrainMs,
    } satisfies ExecutionSessionOptions;
    const hostProfiles = host.get(hostExecutionProfiles) ?? [];
    return { host, execution, modules, identity: host.get(accessServices.identity), webhooks: host.get(automationServices.webhookIngress),
      diagnostics: {
        plugins: host.plugins,
        hostProfiles: hostProfiles.map(({ id, version, modelRoutes, toolCatalogs }) => ({
          id, version, routes: (modelRoutes ?? []).map(({ id, version, model, mode }) => ({
            id, version, ...(mode === "execution" ? { mode } : { model }),
          })),
          catalogs: (toolCatalogs ?? []).map(({ id, version }) => ({ id, version })),
        })),
      },
      modelCatalog: host.require(agentServices.models) };
  } catch (error) {
    await host.close();
    throw error;
  }
}

/** Start the standard execution services without loading the public API or an application UI. */
export async function openHyperbot(options: HyperbotProfileOptions, reports?: ExecutionReports) {
  const { host, execution, modelCatalog } = await activateHyperbotProfile(options);
  let session: ReturnType<typeof createExecutionSession> | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    try { await session?.close(); }
    finally { await host.close(); }
  })();
  try {
    session = createExecutionSession(execution, reports);
    await session.prepare();
    session.startBackground();
    const executionEventPage = execution.store.executionEventPage?.bind(execution.store);
    return { store: execution.store, artifacts: session.artifacts, queue: session.queue, modelCatalog,
      hostExecutions: session.hostExecutions, executionEventPage, close };
  } catch (error) {
    await close();
    throw error;
  }
}
