import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RollingSummary, type HyperbotPlugin, type ModelCatalog, type ScheduleSource, type ScopedToolProvider, type ServerExtensionV1, type SummarizeContext,
  type ToolProvider } from "@hyperbot/core";

const componentId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const methods = {
  identity: ["resolve"],
  authorization: ["allows"],
  messageRouter: ["route"],
  handoffPolicy: ["allows"],
  contextCompressor: ["compact"],
  memoryRetriever: ["retrieve"],
  memoryCapture: ["extract"],
  memoryStore: ["open"],
  artifactStore: ["open"],
  attachmentTextReader: ["supports", "read"],
  computerBackend: ["running", "start", "stop", "snapshot", "input", "clearClipboard"],
  desktopArchives: ["captureIds", "capture", "checkRestore", "restore"],
  localTools: ["definitions", "execute"],
  connectorTransport: ["link", "isActive", "disableAccount", "loadTool", "execute", "createTrigger", "disableTrigger", "verifyEvent"],
  webhookIngress: ["verify"],
  resultPublisher: ["publish"],
} satisfies Partial<Record<keyof ServerExtensionV1, string[]>>;
const versioned = new Set(["contextCompressor", "resultPublisher", "memoryStore", "memoryCapture", "artifactStore",
  "attachmentTextReader", "connectorTransport", "desktopArchives"]);
type ServerComponents = Omit<ServerExtensionV1, "apiVersion" | "id" | "version">;
const factories = ["scheduleSource", "modelCatalog"] as const;
const singleComponents = [...Object.keys(methods) as (keyof typeof methods)[], ...factories] as const;

function hasMethods(value: unknown, required: readonly string[]): boolean {
  return value !== null && typeof value === "object" && required.every((key) => typeof Reflect.get(value, key) === "function");
}

function hasIdentity(value: unknown): value is { id: string; version: string } {
  if (!value || typeof value !== "object") return false;
  const { id, version } = value as { id?: unknown; version?: unknown };
  return typeof id === "string" && typeof version === "string" && componentId.test(id) && componentId.test(version);
}

function extensionTools(extension: ServerExtensionV1): (ToolProvider | ScopedToolProvider)[] {
  return [...(extension.localTools ? [extension.localTools] : []), ...(extension.toolProviders ?? []),
    ...(extension.scopedToolProviders ?? [])];
}

export async function loadServerExtension(path?: string): Promise<ServerExtensionV1 | undefined> {
  if (!path) return undefined;
  if (!path.trim()) throw new Error("HYPERBOT_SERVER_EXTENSION requires a local module path");
  const loaded = (await import(pathToFileURL(resolve(path)).href)).default as ServerExtensionV1 | undefined;
  if (!loaded || typeof loaded !== "object" || loaded.apiVersion !== 1 || !hasIdentity(loaded)) {
    throw new Error("Server extension requires apiVersion 1, an ID and a version");
  }
  for (const key of Object.keys(loaded)) {
    if (![...singleComponents, "apiVersion", "id", "version", "toolProviders", "scopedToolProviders", "plugins"].includes(key)) {
      throw new Error(`Unknown server extension component: ${key}`);
    }
  }
  if (loaded.plugins !== undefined && (!Array.isArray(loaded.plugins)
    || loaded.plugins.some((plugin) => !hasIdentity(plugin) || !hasMethods(plugin, ["activate"])))) {
    throw new Error("Invalid server extension component: plugins");
  }
  for (const [key, required] of Object.entries(methods)) {
    const component: unknown = Reflect.get(loaded, key);
    if (key === "contextCompressor" && typeof component === "function") continue;
    if (component !== undefined && (!hasMethods(component, required)
      || (versioned.has(key) && !hasIdentity(component)))) {
      throw new Error(`Invalid server extension component: ${key}`);
    }
  }
  for (const key of ["toolProviders", "scopedToolProviders"] as const) {
    const providers = loaded[key];
    if (providers !== undefined && (!Array.isArray(providers) || providers.some((provider) => !hasMethods(provider, methods.localTools)))) {
      throw new Error(`Invalid server extension component: ${key}`);
    }
  }
  const providerIds = new Set<string>();
  for (const provider of extensionTools(loaded)) {
    const implementation = provider.implementation;
    if (implementation === undefined) continue;
    if (!hasIdentity(implementation)) throw new Error("Versioned tool providers require a stable ID and version");
    if (providerIds.has(implementation.id)) {
      throw new Error(`Duplicate tool provider ID in extension ${loaded.id}: ${implementation.id}`);
    }
    providerIds.add(implementation.id);
  }
  const computer = loaded.computerBackend;
  if (computer && (![computer.width, computer.height].every((size) => Number.isSafeInteger(size) && size > 0)
    || (computer.checkpointRevision !== undefined && typeof computer.checkpointRevision !== "function")
    || (computer.exportFile !== undefined && typeof computer.exportFile !== "function")
    || (computer.stageArtifact !== undefined && typeof computer.stageArtifact !== "function"))) {
    throw new Error("Invalid server extension component: computerBackend");
  }
  const archives = loaded.desktopArchives;
  if (archives && (typeof archives.format !== "string" || !componentId.test(archives.format) || !Array.isArray(archives.restoreFormats)
    || !archives.restoreFormats.every((format) => typeof format === "string" && componentId.test(format)))) {
    throw new Error("Invalid server extension component: desktopArchives");
  }
  for (const name of factories) {
    if (loaded[name] !== undefined && typeof loaded[name] !== "function") throw new Error(`Invalid server extension component: ${name}`);
  }
  if (loaded.webhookIngress?.verifyBearer !== undefined && typeof loaded.webhookIngress.verifyBearer !== "function") {
    throw new Error("Invalid server extension component: webhookIngress");
  }
  const retriever = loaded.memoryRetriever;
  if ((retriever?.retrieveIds !== undefined && typeof retriever.retrieveIds !== "function")
    || (retriever?.implementation !== undefined && !hasIdentity(retriever.implementation))) {
    throw new Error("Invalid server extension component: memoryRetriever");
  }
  return loaded;
}

export function configureModelCatalog(extension: Pick<ServerComponents, "modelCatalog">, native: ModelCatalog): ModelCatalog {
  if (!extension.modelCatalog) return native;
  const catalog = extension.modelCatalog(native);
  if (!hasMethods(catalog, ["list"])) throw new Error("Server extension modelCatalog must return a model catalog");
  return catalog;
}

export function configureContextCompressor(extension: Pick<ServerComponents, "contextCompressor">, summarize: SummarizeContext) {
  const defaultCompressor = new RollingSummary(summarize, "agent-core-full-compact", "1");
  const custom = extension.contextCompressor;
  if (typeof custom !== "function") return custom ?? defaultCompressor;
  const policy = custom({ defaultCompressor, summarize });
  if (!hasMethods(policy, methods.contextCompressor) || !hasIdentity(policy)) {
    throw new Error("Server extension contextCompressor must return a versioned context policy");
  }
  return policy;
}

export async function loadServerExtensions(env: NodeJS.ProcessEnv = process.env, profilePaths: readonly string[] = []) {
  const { HYPERBOT_SERVER_EXTENSION: legacy, HYPERBOT_SERVER_EXTENSIONS: list } = env;
  const paths = [...profilePaths, ...(legacy ? [legacy] : [])];
  if (list) {
    let parsed: unknown;
    try { parsed = JSON.parse(list); } catch { throw new Error("HYPERBOT_SERVER_EXTENSIONS requires a JSON array of local module paths"); }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item.trim())) {
      throw new Error("HYPERBOT_SERVER_EXTENSIONS requires a JSON array of local module paths");
    }
    paths.push(...parsed);
  }

  const modules = new Map<string, string>();
  const components: ServerComponents = {};
  const owners = new Map<string, string>();
  const toolProviders = [];
  const scopedToolProviders = [];
  const toolProviderBindings = new Map<ToolProvider | ScopedToolProvider, string>();
  const plugins = new Map<string, HyperbotPlugin>();
  for (const path of paths) {
    const extension = (await loadServerExtension(path))!;
    if (modules.has(extension.id)) throw new Error(`Duplicate server extension ID: ${extension.id}`);
    modules.set(extension.id, extension.version);
    for (const plugin of extension.plugins ?? []) {
      if (plugins.has(plugin.id)) throw new Error(`Duplicate plugin ID across server extensions: ${plugin.id}`);
      plugins.set(plugin.id, plugin);
    }
    for (const slot of singleComponents) {
      const component = extension[slot];
      if (component === undefined) continue;
      const owner = owners.get(slot);
      if (owner) throw new Error(`Server extensions ${owner} and ${extension.id} both provide ${slot}`);
      owners.set(slot, extension.id);
      Object.assign(components, { [slot]: component });
    }
    toolProviders.push(...extension.toolProviders ?? []);
    scopedToolProviders.push(...extension.scopedToolProviders ?? []);
    for (const provider of extensionTools(extension)) {
      const implementation = provider.implementation;
      const identity = implementation
        ? ["extension-tool", extension.id, implementation.id, implementation.version]
        : ["extension", extension.id, extension.version];
      toolProviderBindings.set(provider, JSON.stringify(identity));
    }
  }
  if (toolProviders.length) Object.assign(components, { toolProviders });
  if (scopedToolProviders.length) Object.assign(components, { scopedToolProviders });
  const retriever = components.memoryRetriever;
  const retrieverOwner = owners.get("memoryRetriever");
  const retrieverVersion = retrieverOwner && modules.get(retrieverOwner);
  if (retriever && !retriever.implementation && retrieverOwner && retrieverVersion) {
    Object.assign(components, { memoryRetriever: {
      implementation: { id: retrieverOwner, version: retrieverVersion },
      retrieve: retriever.retrieve.bind(retriever),
      retrieveIds: retriever.retrieveIds?.bind(retriever),
    } });
  }
  const backendOwner = owners.get("computerBackend");
  const computerBackendRevision = backendOwner ? `${backendOwner}@${modules.get(backendOwner)}` : undefined;
  return { components, modules, computerBackendRevision, toolProviderBindings, plugins };
}

export function configureScheduleSource(extension: Pick<ServerComponents, "scheduleSource"> | undefined,
                                        native: ScheduleSource): ScheduleSource | undefined {
  if (!extension?.scheduleSource) return undefined;
  const source = extension.scheduleSource({ due: (now) => native.due(now).map(({ id }) => ({ id })) });
  if (!hasMethods(source, ["due"])) throw new Error("Server extension scheduleSource must return a schedule source");
  return source;
}
