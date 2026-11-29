import { dirname, join } from "node:path";
import { accessServices, automationServices, groupServices, storageServices, usageServices, type ArtifactStore, type MemoryStore } from "@hyperbot/core";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { eventServices } from "@hyperbot/events";
import { FileArtifactStore, MemoryArtifactStore } from "./artifacts.js";
import { dataFile, lockDataDirectory, requireRestoredDirectory } from "./data-directory.js";
import { openServerStorage, storageSelection } from "./data-storage.js";
import type { FeatureSwitches } from "./features.js";
import { stateServices } from "./state-plugins.js";
import { Store } from "./store.js";

export { Store } from "./store.js";
export { stateServices, sqliteStateFactories, sqliteStatePlugins } from "./state-plugins.js";
export { Sqlite } from "./database.js";
export { storageSelection } from "./data-storage.js";

export const persistenceServices = Object.freeze({
  store: pluginService<Store>("state-store"),
  artifacts: pluginService<ArtifactStore>("artifact-store"),
  memories: pluginService<MemoryStore>("memory-store"),
});

export function sqlitePlugin(configuredPath: string, features: FeatureSwitches): HyperbotPlugin {
  const { store, artifacts, memories } = persistenceServices;
  const optional = [accessServices.authorization, groupServices.router, groupServices.handoff, groupServices.publisher,
    storageServices.memoryAdapter, storageServices.artifactAdapter, usageServices.policy, eventServices.transport];
  return {
    id: "sqlite-persistence", version: "1", provides: [store, artifacts, memories],
    optional, requires: Object.values(stateServices),
    activate(host) {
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
      const state = new Store(path, features, publisher, {
        authorization: host.get(accessServices.authorization),
        messageRouter: host.get(groupServices.router),
        handoffPolicy: host.get(groupServices.handoff),
        usagePolicy: host.get(usageServices.policy),
        eventTransport: host.get(eventServices.transport),
      }, {
        conversation: host.require(stateServices.conversation),
        approvals: host.require(stateServices.approvals),
        agentSession: host.require(stateServices.agentSession),
      });
      host.onDispose(() => state.close());
      const storage = openServerStorage(path, storageSelection(host), features.enabled("bot-memory"));
      host.onDispose(() => storage.close());
      const files = storage.artifacts ?? (path === ":memory:" ? new MemoryArtifactStore() : new FileArtifactStore(join(directory, "artifacts")));
      host.provide(store, state);
      host.provide(artifacts, files);
      host.provide(memories, storage.memories ?? state);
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
