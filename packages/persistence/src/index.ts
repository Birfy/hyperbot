import { dirname, join } from "node:path";
import type { ArtifactStore, MemoryStore, ServerExtensionV1 } from "@hyperbot/core";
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
                             extension: Pick<ServerExtensionV1, "resultPublisher" | "authorization" | "messageRouter" | "handoffPolicy"
                               | "memoryStore" | "artifactStore">): HyperbotPlugin {
  const { store, artifacts, memories } = persistenceServices;
  return { id: "sqlite-persistence", version: "1", provides: [store, artifacts, memories], activate(host) {
    const path = configuredPath === ":memory:" ? configuredPath : dataFile(configuredPath);
    const directory = dirname(path);
    if (path !== ":memory:") {
      host.onDispose(lockDataDirectory(directory));
      requireRestoredDirectory(directory);
    }
    const state = new Store(path, features, extension.resultPublisher, extension);
    host.onDispose(() => state.close());
    const storage = openServerStorage(path, extension, features.enabled("bot-memory"));
    host.onDispose(() => storage.close());
    const files = storage.artifacts ?? (path === ":memory:" ? new MemoryArtifactStore() : new FileArtifactStore(join(directory, "artifacts")));
    host.provide(store, state);
    host.provide(artifacts, files);
    host.provide(memories, storage.memories ?? state);
  } };
}
