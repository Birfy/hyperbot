import { dirname, join } from "node:path";
import { accessServices, groupServices, type ArtifactStore, type MemoryStore, type ServerExtensionV1 } from "@hyperbot/core";
import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { FileArtifactStore, MemoryArtifactStore } from "./artifacts.js";
import { dataFile, lockDataDirectory, requireRestoredDirectory } from "./data-directory.js";
import { openServerStorage } from "./data-storage.js";
import type { FeatureSwitches } from "./features.js";
import { Store } from "./store.js";

export { Store } from "./store.js";
export { Sqlite } from "./database.js";

export const persistenceServices = Object.freeze({
  store: pluginService<Store>("state-store"),
  artifacts: pluginService<ArtifactStore>("artifact-store"),
  memories: pluginService<MemoryStore>("memory-store"),
});

export function sqlitePlugin(configuredPath: string, features: FeatureSwitches,
                             extension: Pick<ServerExtensionV1, "memoryStore" | "artifactStore">): HyperbotPlugin {
  const { store, artifacts, memories } = persistenceServices;
  const optional = [accessServices.authorization, groupServices.router, groupServices.handoff, groupServices.publisher];
  return { id: "sqlite-persistence", version: "1", provides: [store, artifacts, memories], optional, activate(host) {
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
    });
    host.onDispose(() => state.close());
    const storage = openServerStorage(path, extension, features.enabled("bot-memory"));
    host.onDispose(() => storage.close());
    const files = storage.artifacts ?? (path === ":memory:" ? new MemoryArtifactStore() : new FileArtifactStore(join(directory, "artifacts")));
    host.provide(store, state);
    host.provide(artifacts, files);
    host.provide(memories, storage.memories ?? state);
  } };
}
