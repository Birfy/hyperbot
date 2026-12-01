import { dirname, join } from "node:path";
import { accessServices, automationServices, groupServices, storageServices, usageServices, type ArtifactStore, type MemoryStore } from "@hyperbot/core";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { eventServices } from "@hyperbot/events";
import { FileArtifactStore, MemoryArtifactStore } from "./artifacts.js";
import { dataFile, lockDataDirectory, requireRestoredDirectory } from "./data-directory.js";
import { storageSelection } from "./data-storage.js";
import type { FeatureSwitches } from "./features.js";
import { sqliteStatePlugins as sqliteTransactionPlugins } from "./state-plugins.js";
import { sqliteRuntimeStorePlugin, storeFactoryService } from "./sqlite-store-plugin.js";
import type { RuntimeStore } from "./runtime-store.js";

export { Store } from "./store.js";
export { defaultGroupRouterPlugin } from "./group-router.js";
export { connectorServices, publicConnectorAuthConfigId, type ConnectorGateway, type ConnectorPolicy, type ConnectorToolkitPolicy } from "./connector-gateway.js";
export type { ClaimedRun, ComputerHandbackAction, ContextSnapshot, MemoryCaptureJob, NativeAgentSnapshot } from "./store.js";
export { stateServices, sqliteStateFactories } from "./state-plugins.js";
export { openSqliteRuntimeStorage, sqliteRuntimeStorePlugin } from "./sqlite-store-plugin.js";
export type { RuntimeStore, RuntimeStorage, RuntimeStorageOptions, RuntimeStoreFactory } from "./runtime-store.js";
export { Sqlite } from "./database.js";
export { storageSelection } from "./data-storage.js";
export const sqliteStatePlugins = [...sqliteTransactionPlugins, sqliteRuntimeStorePlugin] as const;

export const persistenceServices = Object.freeze({
  storeFactory: storeFactoryService,
  store: pluginService<RuntimeStore>("state-store"),
  artifacts: pluginService<ArtifactStore>("artifact-store"),
  memories: pluginService<MemoryStore>("memory-store"),
});

export function runtimePersistencePlugin(configuredPath: string, features: FeatureSwitches): HyperbotPlugin {
  const { store, artifacts, memories } = persistenceServices;
  const optional = [accessServices.authorization, groupServices.router, groupServices.team, groupServices.handoff, groupServices.publisher,
    storageServices.memoryAdapter, storageServices.artifactAdapter, usageServices.policy, eventServices.transport];
  return {
    id: "runtime-persistence", version: "1", provides: [store, artifacts, memories],
    optional, requires: [storeFactoryService],
    async activate(host) {
      const path = configuredPath === ":memory:" ? configuredPath : dataFile(configuredPath);
      const directory = dirname(path);
      if (path !== ":memory:") {
        host.onDispose(lockDataDirectory(directory));
        requireRestoredDirectory(directory);
      }
      const publisher = host.get(groupServices.publisher);
      if (publisher && (![publisher.id, publisher.version].every((value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value))
        || typeof publisher.publish !== "function")) {
        throw new Error("Group publisher requires a stable ID, version and publish method");
      }
      const storage = await host.require(storeFactoryService)({
        path, features, publisher, adapters: storageSelection(host), policies: {
          authorization: host.get(accessServices.authorization),
          messageRouter: host.get(groupServices.router),
          teamPlanner: host.get(groupServices.team),
          handoffPolicy: host.get(groupServices.handoff),
          usagePolicy: host.get(usageServices.policy),
          eventTransport: host.get(eventServices.transport),
        },
      });
      host.onDispose(() => storage.close());
      const files = storage.artifacts ?? (path === ":memory:" ? new MemoryArtifactStore() : new FileArtifactStore(join(directory, "artifacts")));
      host.provide(store, storage.store);
      host.provide(artifacts, files);
      host.provide(memories, storage.memories ?? storage.store);
    },
  };
}

export const sqliteScheduleCandidates: HyperbotPlugin = {
  id: "schedule-candidates",
  version: "1",
  provides: [automationServices.scheduleCandidates],
  requires: [persistenceServices.store],
  activate(host) {
    const state = host.require(persistenceServices.store);
    host.provide(automationServices.scheduleCandidates, { due: (now) => state.schedules.due(now).map(({ id }) => ({ id })) });
  },
};

export const sqliteScheduleDispatch: HyperbotPlugin = {
  id: "schedule-dispatch", version: "1", provides: [automationServices.scheduleDispatch], requires: [persistenceServices.store],
  activate(host) {
    const state = host.require(persistenceServices.store);
    host.provide(automationServices.scheduleDispatch, (id, now, activeSince) => !!state.processScheduledRun(id, now, activeSince)?.runId);
  },
};

export const sqliteConversationSchedules: HyperbotPlugin = {
  id: "sqlite-conversation-schedules",
  version: "1",
  provides: [automationServices.conversationSchedules],
  requires: [persistenceServices.store],
  activate(host) {
    const state = host.require(persistenceServices.store);
    host.provide(automationServices.conversationSchedules, {
      accepts: state.acceptsConversationSchedule.bind(state),
      register: state.registerConversationSchedule.bind(state),
    });
  },
};
