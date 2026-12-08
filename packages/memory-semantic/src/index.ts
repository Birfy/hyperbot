import { AgentCoreMemoryRecall } from "@hyperbot/agent-core";
import { agentServices, type MemoryRetriever } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export type SemanticSearch = NonNullable<MemoryRetriever["semanticCandidates"]>;

/** Only revision references cross the provider boundary. The host resolves current authorized text. */
export function semanticMemoryPlugin(search: SemanticSearch): HyperbotPlugin {
  return {
    id: "bot-memory-recall", version: "3", requires: [agentServices.runtime], provides: [agentServices.memoryRecall],
    activate(host) {
      const native = new AgentCoreMemoryRecall(host.require(agentServices.runtime));
      host.provide(agentServices.memoryRecall, {
        implementation: { id: "agent-core-hybrid", version: "1" },
        retrieve: native.retrieve.bind(native), retrieveIds: native.retrieveIds.bind(native),
        semanticCandidates: search,
      });
    },
  };
}

export interface MemoryVector {
  id: string;
  version: number;
  vector: readonly number[];
}

/** Small local vector collections can avoid a separate vector database. */
export function cosineSearch(embed: (text: string, signal: AbortSignal) => Promise<readonly number[]>,
  vectors: (scope: Parameters<SemanticSearch>[0]) => Iterable<MemoryVector>, threshold = 0.75): SemanticSearch {
  return async scope => {
    const query = await embed(scope.query, scope.signal);
    const norm = Math.hypot(...query);
    const hits = [];
    for (const { id, version, vector } of vectors(scope)) {
      scope.signal.throwIfAborted();
      if (!norm || vector.length !== query.length) continue;
      const score = vector.reduce((sum, v, i) => sum + v * query[i], 0) / (norm * Math.hypot(...vector));
      if (Number.isFinite(score) && score >= threshold) hits.push({ id, version, score });
    }
    return hits.sort((a,b) => b.score - a.score).slice(0, 20).map(({ id, version }) => ({ id, version }));
  };
}
