import type { HyperbotPlugin } from "@hyperbot/runtime";
import { agentServices, KeywordMemories, type AgentCoreRuntime,
  type ServerExtensionV1 } from "@hyperbot/core";
import { AgentCoreMemoryCapture } from "./memory-capture.js";
import { configureContextCompressor, configureModelCatalog } from "./providers.js";

export function agentPlugins(createRuntime: () => AgentCoreRuntime,
    extensions: Pick<ServerExtensionV1, "contextCompressor" | "modelCatalog" | "memoryRetriever" | "memoryCapture">,
    captureAvailable: boolean): readonly HyperbotPlugin[] {
  const { runtime, context, models, memoryRecall, memoryCapture } = agentServices;
  return [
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
}
