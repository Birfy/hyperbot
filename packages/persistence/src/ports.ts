import type { ArtifactStore, MemoryStore } from "@hyperbot/core";
import { pluginService } from "@hyperbot/runtime";
import type { RuntimeStore, RuntimeStoreFactory } from "./runtime-store.js";

export type { RuntimeStore, RuntimeStorage, RuntimeStorageOptions, RuntimeStoreFactory } from "./runtime-store.js";

export const persistenceServices = Object.freeze({
  storeFactory: pluginService<RuntimeStoreFactory>("runtime-store-factory"),
  store: pluginService<RuntimeStore>("state-store"),
  artifacts: pluginService<ArtifactStore>("artifact-store"),
  memories: pluginService<MemoryStore>("memory-store"),
});
