import { pluginService, type HyperbotPlugin } from "@hyperbot/runtime";
import { openServerStorage } from "./data-storage.js";
import { sqliteStateFactories, stateServices, type StateFactories } from "./state-plugins.js";
import { Store } from "./store.js";
import type { RuntimeStorage, RuntimeStorageOptions, RuntimeStoreFactory } from "./runtime-store.js";

export const storeFactoryService = pluginService<RuntimeStoreFactory>("runtime-store-factory");

export function openSqliteRuntimeStorage({ path, features, publisher, policies, adapters }: RuntimeStorageOptions,
                                         factories: StateFactories = sqliteStateFactories): RuntimeStorage {
  const store = new Store(path, features, publisher, policies, factories);
  try {
    const storage = openServerStorage(path, adapters, features.enabled("bot-memory"));
    return { store, artifacts: storage.artifacts, memories: storage.memories, close() {
      try { storage.close(); }
      finally { store.close(); }
    } };
  } catch (error) {
    store.close();
    throw error;
  }
}

export const sqliteRuntimeStorePlugin: HyperbotPlugin = {
  id: "sqlite-runtime-store", version: "1", provides: [storeFactoryService], requires: Object.values(stateServices),
  activate(host) {
    const factories = {
      conversation: host.require(stateServices.conversation),
      approvals: host.require(stateServices.approvals),
      agentSession: host.require(stateServices.agentSession),
    };
    host.provide(storeFactoryService, (options) => openSqliteRuntimeStorage(options, factories));
  },
};
