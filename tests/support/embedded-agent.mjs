import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { agentStateChannelPlugin, createRunTools, executionPlugin, executionServices } from "../../packages/execution/dist/index.js";
import { ContextBuilder } from "../../packages/execution/dist/context.js";
import { FeatureSwitches } from "../../packages/persistence/dist/features.js";
import { persistenceServices, sqlitePlugin, sqliteStatePlugins } from "../../packages/persistence/dist/index.js";
import { activatePlugins } from "../../packages/runtime/dist/index.js";

export async function openEmbeddedAgent(path, runtime) {
  const host = await activatePlugins([
    ...sqliteStatePlugins, sqlitePlugin(path, new FeatureSwitches()), agentStateChannelPlugin, executionPlugin,
  ], [executionServices.queue, executionServices.agentStateChannel], "required");
  try {
    const store = host.require(persistenceServices.store);
    const artifacts = host.require(persistenceServices.artifacts);
    const memories = host.require(persistenceServices.memories);
    const channel = host.require(executionServices.agentStateChannel)();
    const { registry } = createRunTools({ store, memories, artifacts }, {});
    const issues = [];
    const queue = host.require(executionServices.queue)(store, runtime, new ContextBuilder(new RecentTurns(4_000)),
      memories, new KeywordMemories(), (error, _runId, code) => issues.push(code ?? error),
      registry, artifacts, 1, channel.bridge);
    await channel.start();
    queue.start();
    return { store, queue, channel, issues, close: () => host.close() };
  } catch (error) {
    await host.close();
    throw error;
  }
}
