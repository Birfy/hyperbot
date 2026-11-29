import { openSqliteRuntimeStorage, persistenceServices } from "../../packages/persistence/dist/index.js";

export function runtimeStorageFixture(open = openSqliteRuntimeStorage) {
  return {
    id: "fixture-runtime-storage",
    version: "1",
    provides: [persistenceServices.storeFactory],
    activate(host) {
      host.provide(persistenceServices.storeFactory, async (options) => {
        const storage = await open(options);
        const delegate = storage.store;
        const store = new Proxy(Object.create(null), {
          get(_target, member) {
            const value = Reflect.get(delegate, member);
            return typeof value === "function" ? value.bind(delegate) : value;
          },
        });
        return { store, artifacts: storage.artifacts, memories: storage.memories, close: () => storage.close() };
      });
    },
  };
}
