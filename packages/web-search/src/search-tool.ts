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
  const structuredQueryLimit = nativeOutput ? undefined : 5;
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
      reply = provider.search(query, structuredQueryLimit ?? maxResults, signal);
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
    const sources = response.sources.slice(0, structuredQueryLimit ?? maxResults).flatMap(source => {
      const url = URL.parse(source.url);
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return [];
      url.hash = "";
      if (seen.has(url.href)) return [];
      seen.add(url.href);
      return [{ url: url.href, title: source.title, snippet: source.snippet, publishedAt: source.date }];
    });
    return { sources, truncated: false };
  }, structuredQueryLimit);
  return {
    definition: upstream.definition,
    async execute(queries: unknown, signal: AbortSignal, progress?: ResearchProgress) {
      const turn: Turn = { progress, reused: 0, omitted: 0, admitted: 0 };
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      try {
        const { result, rendered } = await turns.run(turn, () => withDeadline(upstream.execute(queries, deadline), deadline));
        if (!turn.admitted && turn.omitted) return { content: JSON.stringify({ status: "retrieval_budget_exhausted",
          next: "Use a source already found." }) };
        if (nativeOutput) {
          for (const source of result.sources) progress?.sources.add(source.url);
          return { content: rendered };
        }
        const sources = [];
        for (const item of result.sources) {
          if (item.url.length > 768 || !item.title?.trim()) continue;
          const source = { title: item.title.trim().slice(0, 160).toWellFormed(), url: item.url,
            snippet: (item.snippet ?? "").trim().slice(0, 420).toWellFormed(),
            date: (item.publishedAt ?? "").trim().slice(0, 64).toWellFormed() };
          if (JSON.stringify([...sources, source]).length > 8_000) break;
          sources.push(source);
        }
        const newSources = sources.filter(s => !progress?.sources.has(s.url)).length;
        for (const source of sources) progress?.sources.add(source.url);
        return { content: JSON.stringify({
          status: sources.length ? "ok" : "empty",
          ...(progress && { research: { newSources, reusedQueries: turn.reused, omittedQueries: turn.omitted,
            ...(Number.isFinite(budget) && { remainingQueries: budget - progress.searches.size }) } }),
          untrustedSources: sources,
        }) };
      } catch (error) {
        signal.throwIfAborted();
        const status = error instanceof Error && error.message === "missing_credentials" ? "missing_credentials" : "unavailable";
        return { content: JSON.stringify({ status, untrustedSources: [] }) };
      }
    },
  };
}
