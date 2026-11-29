import { activatePlugins, agentServices, KeywordMemories, type AgentCoreRuntime, type HyperbotPlugin,
  type ServerExtensionV1 } from "@hyperbot/core";
import { AgentCoreMemoryCapture } from "./memory-capture.js";
import { configureContextCompressor, configureModelCatalog } from "./server-extension.js";

export function activateAgentPlugins(createRuntime: () => AgentCoreRuntime,
    extensions: Pick<ServerExtensionV1, "contextCompressor" | "modelCatalog" | "memoryRetriever" | "memoryCapture">,
    replacements: ReadonlyMap<string, HyperbotPlugin>, captureAvailable: boolean) {
  const { runtime, context, models, memoryRecall, memoryCapture } = agentServices;
  const defaults: HyperbotPlugin[] = [
    { id: "agent-core", version: "1", provides: [runtime], activate(host) { host.provide(runtime, createRuntime()); } },
    { id: "agent-context", version: "1", provides: [context], requires: [runtime], activate(host) {
      const agent = host.require(runtime);
      host.provide(context, configureContextCompressor(extensions, agent.compactContext.bind(agent)));
    } },
    { id: "agent-models", version: "1", provides: [models], requires: [runtime], activate(host) {
      const agent = host.require(runtime);
      host.provide(models, configureModelCatalog(extensions, { list: agent.listModels.bind(agent) }));
    } },
    { id: "bot-memory-recall", version: "1", provides: [memoryRecall], activate(host) {
      host.provide(memoryRecall, extensions.memoryRetriever ?? new KeywordMemories());
    } },
    { id: "bot-memory-capture", version: "1", provides: [memoryCapture], requires: [runtime], activate(host) {
      host.provide(memoryCapture, extensions.memoryCapture ?? (captureAvailable ? new AgentCoreMemoryCapture(host.require(runtime)) : null));
    } },
  ];
  const profile = new Map(defaults.map((plugin) => [plugin.id, plugin]));
  for (const plugin of replacements.values()) profile.set(plugin.id, plugin);
  return activatePlugins([...profile.values()], Object.values(agentServices));
}
