import { AsyncLocalStorage } from "node:async_hooks";
import { withDeadline } from "@hyperbot/runtime";
import { registerSearch } from "../upstream/dsh.mjs";
import type { ResearchProgress } from "./research-progress.js";
import type { WebSearchProvider } from "./service.js";

interface Turn {
  progress?: ResearchProgress;
  reused: number;
  omitted: number;
  admitted: number;
}

export function searchTool(provider: WebSearchProvider, budget: number, nativeOutput: boolean) {
  const turns = new AsyncLocalStorage<Turn>();
  const upstream = registerSearch(async ({ query, maxResults }, signal) => {
    const turn = turns.getStore();
    if (!turn) throw new Error("Missing tool scope");
    const cache = turn.progress?.searches;
    const key = query.trim().toLowerCase().replace(/\s+/gu, " ");
    let reply = cache?.get(key);
    if (reply) {
      turn.reused++;
    } else {
      if (cache && cache.size >= budget) {
        turn.omitted++;
        return { sources: [], truncated: true };
      }
      reply = provider.search(query, maxResults, signal);
      cache?.set(key, reply);
    }
    turn.admitted++;
    const response = await reply.catch(error => {
      if (cache?.get(key) === reply) cache?.delete(key);
      throw error;
    });
    if (response.status !== "ok") {
      if (cache?.get(key) === reply) cache?.delete(key);
      throw new Error(response.status);
    }
    const seen = new Set<string>();
    const sources = response.sources.flatMap(source => {
      const url = URL.parse(source.url);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return [];
      url.hash = "";
      if (seen.has(url.href)) return [];
      seen.add(url.href);
      return [{ url: url.href, title: source.title, snippet: source.snippet, publishedAt: source.date }];
    });
    return { sources, truncated: false };
  });
  return {
    definition: upstream.definition,
    async execute(queries: unknown, signal: AbortSignal, progress?: ResearchProgress) {
      const turn: Turn = { progress, reused: 0, omitted: 0, admitted: 0 };
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      try {
        const { result, rendered } = await turns.run(turn, () => withDeadline(upstream.execute(queries, deadline), deadline));
        if (!turn.admitted && turn.omitted) return { content: JSON.stringify({ status: "retrieval_budget_exhausted",
          next: "Use a source already found." }) };
        const newSources = result.sources.filter(s => !progress?.sources.has(s.url)).length;
        for (const source of result.sources) progress?.sources.add(source.url);
        if (nativeOutput) return { content: rendered };
        return { content: JSON.stringify({
          status: result.sources.length ? "ok" : "empty",
          ...(progress && { research: { newSources, reusedQueries: turn.reused, omittedQueries: turn.omitted,
            remainingQueries: budget - progress.searches.size } }),
          untrustedSources: result.sources.map(s => ({ title: s.title, url: s.url, snippet: s.snippet ?? "", date: s.publishedAt ?? "" })),
        }) };
      } catch (error) {
        signal.throwIfAborted();
        const status = error instanceof Error && error.message === "missing_credentials" ? "missing_credentials" : "unavailable";
        return { content: JSON.stringify({ status, untrustedSources: [] }) };
      }
    },
  };
}
