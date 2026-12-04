declare const serviceType: unique symbol;
declare const collectionType: unique symbol;

export interface PluginService<T> {
  readonly id: string;
  readonly [serviceType]?: T;
}

export function pluginService<T>(id: string): PluginService<T> {
  return Object.freeze({ id });
}

export interface PluginCollection<T> {
  readonly id: string;
  readonly [collectionType]?: T;
}

export function pluginCollection<T>(id: string): PluginCollection<T> {
  return Object.freeze({ id });
}

type PluginOwner = Readonly<{ id: string; version: string }>;

type Dispose = () => void | Promise<void>;

/** Work started when the application is ready and stopped before its dependencies are disposed. */
export interface BackgroundRunner {
  start(): void;
  stop(): void | Promise<void>;
}

export interface PluginContext {
  require<T>(service: PluginService<T>): T;
  get<T>(service: PluginService<T>): T | undefined;
  provider(service: PluginService<unknown>): PluginOwner | undefined;
  provide<T>(service: PluginService<T>, value: NoInfer<T>): void;
  contribute<T>(collection: PluginCollection<T>, value: NoInfer<T>): void;
  onDispose(dispose: Dispose): void;
}

export interface HyperbotPlugin {
  readonly id: string;
  readonly version: string;
  readonly provides?: readonly PluginService<unknown>[];
  readonly requires?: readonly PluginService<unknown>[];
  readonly optional?: readonly PluginService<unknown>[];
  readonly contributes?: readonly PluginCollection<unknown>[];
  activate(context: PluginContext): void | Promise<void>;
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export async function activatePlugins(plugins: readonly HyperbotPlugin[], required: readonly PluginService<unknown>[] = [],
                                      selection: "all" | "required" = "all") {
  const byId = new Map<string, HyperbotPlugin>();
  const owners = new Map<string, HyperbotPlugin>();
  for (const plugin of plugins) {
    if (!identifier.test(plugin.id) || !identifier.test(plugin.version) || byId.has(plugin.id)) {
      throw new Error(`Invalid or duplicate plugin: ${plugin.id}`);
    }
    byId.set(plugin.id, plugin);
    const groups = plugin.contributes?.map(({ id }) => id) ?? [];
    if (groups.some((id) => !identifier.test(id)) || new Set(groups).size !== groups.length) {
      throw new Error(`Invalid or duplicate contribution in plugin ${plugin.id}`);
    }
    for (const service of plugin.provides ?? []) {
      if (!identifier.test(service.id) || owners.has(service.id)) throw new Error(`Invalid or duplicate service: ${service.id}`);
      owners.set(service.id, plugin);
    }
  }
  for (const service of required) {
    if (!owners.has(service.id)) throw new Error(`Profile requires missing service ${service.id}`);
  }

  const visiting = new Set<HyperbotPlugin>();
  const ordered = new Set<HyperbotPlugin>();
  function visit(plugin: HyperbotPlugin): void {
    if (ordered.has(plugin)) return;
    if (visiting.has(plugin)) throw new Error(`Plugin dependency cycle at ${plugin.id}`);
    visiting.add(plugin);
    for (const service of plugin.requires ?? []) {
      const owner = owners.get(service.id);
      if (!owner) throw new Error(`Plugin ${plugin.id} requires missing service ${service.id}`);
      visit(owner);
    }
    for (const service of plugin.optional ?? []) {
      const owner = owners.get(service.id);
      if (owner) visit(owner);
    }
    visiting.delete(plugin);
    ordered.add(plugin);
  }
  if (selection === "required") {
    for (const service of required) visit(owners.get(service.id)!);
  } else for (const plugin of byId.values()) visit(plugin);

  const services = new Map<string, unknown>();
  const collections = new Map<string, Map<HyperbotPlugin, unknown>>();
  const cleanup: Dispose[] = [];
  let closing: Promise<void> | undefined;
  function require<T>(service: PluginService<T>): T {
    if (!services.has(service.id)) throw new Error(`Inactive service: ${service.id}`);
    return services.get(service.id) as T;
  }
  function findProvider(service: PluginService<unknown>): PluginOwner | undefined {
    const plugin = services.has(service.id) ? owners.get(service.id) : undefined;
    return plugin && { id: plugin.id, version: plugin.version };
  }
  function close(): Promise<void> {
    return closing ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      for (const dispose of cleanup.reverse()) {
        try { await dispose(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Plugin shutdown failed");
    });
  }

  try {
    for (const plugin of ordered) {
      const imports = new Set(plugin.requires?.map(({ id }) => id));
      const optional = new Set(plugin.optional?.map(({ id }) => id));
      const exports = new Set(plugin.provides?.map(({ id }) => id));
      const contributions = new Set(plugin.contributes?.map(({ id }) => id));
      let activating = true;
      function requireDeclared(service: PluginService<unknown>) {
        if (!imports.has(service.id) && !optional.has(service.id)) {
          throw new Error(`Plugin ${plugin.id} did not declare ${service.id} as a dependency`);
        }
      }
      cleanup.push(() => {
        for (const id of exports) services.delete(id);
        for (const id of contributions) collections.get(id)?.delete(plugin);
      });
      try {
        await plugin.activate({
          require(service) {
            if (!imports.has(service.id)) throw new Error(`Plugin ${plugin.id} did not declare ${service.id} as a dependency`);
            return require(service);
          },
          get(service) {
            requireDeclared(service);
            return services.has(service.id) ? require(service) : undefined;
          },
          provider(service) {
            requireDeclared(service);
            return findProvider(service);
          },
          provide(service, value) {
            if (!activating || !exports.has(service.id) || services.has(service.id) || value === undefined) {
              throw new Error(`Plugin ${plugin.id} cannot provide ${service.id}`);
            }
            services.set(service.id, value);
          },
          contribute(collection, value) {
            let entries = collections.get(collection.id);
            if (!activating || !contributions.has(collection.id) || entries?.has(plugin) || value === undefined) {
              throw new Error(`Plugin ${plugin.id} cannot contribute to ${collection.id}`);
            }
            if (!entries) collections.set(collection.id, entries = new Map());
            entries.set(plugin, value);
          },
          onDispose(dispose) {
            if (!activating) throw new Error(`Plugin ${plugin.id} has finished activation`);
            cleanup.push(dispose);
          },
        });
        for (const id of exports) {
          if (!services.has(id)) throw new Error(`Plugin ${plugin.id} did not provide ${id}`);
        }
        for (const id of contributions) {
          if (!collections.get(id)?.has(plugin)) throw new Error(`Plugin ${plugin.id} did not contribute to ${id}`);
        }
      } finally { activating = false; }
    }
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Plugin activation and rollback failed"); }
    throw error;
  }
  return {
    require,
    plugins: Object.freeze(Array.from(ordered, ({ id, version }) => Object.freeze({ id, version }))),
    get<T>(service: PluginService<T>): T | undefined { return services.has(service.id) ? require(service) : undefined; },
    collect<T>(collection: PluginCollection<T>): readonly Readonly<{ owner: PluginOwner; value: T }>[] {
      return Array.from(collections.get(collection.id) ?? [], ([{ id, version }, value]) => ({ owner: { id, version }, value: value as T }));
    },
    provider: findProvider,
    close,
  };
}

export { withDeadline } from "./async.js";
