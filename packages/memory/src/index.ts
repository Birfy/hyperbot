import type { Memory } from "@hyperbot/contracts";
import type { MemoryRetriever, MemoryStore, ToolScope } from "@hyperbot/core";

export const memoryText = (text: string): string => text.slice(0, 1_000).toWellFormed();

type References = readonly { id: string; version: number }[];
const turnCache = new WeakMap<MemoryStore, Map<string, { search: MemoryRetriever["semanticCandidates"]; refs: References }>>();

export async function semanticHits(retriever: MemoryRetriever, memories: MemoryStore, scope: ToolScope,
  query: string, visibility: Memory["visibility"] | undefined, signal: AbortSignal): Promise<Memory[]> {
  if (!retriever.semanticCandidates) return [];
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
  try {
    signal.throwIfAborted();
    const revision = memories.memoryRevision?.();
    const key = JSON.stringify([scope.runId, scope.userId, scope.appId, scope.botId, visibility, query, revision]);
    const cache = turnCache.get(memories) ?? new Map<string, { search: MemoryRetriever["semanticCandidates"]; refs: References }>();
    const cached = revision === undefined ? undefined : cache.get(key);
    const refs: References = cached?.search === retriever.semanticCandidates ? cached.refs : await Promise.race([
      retriever.semanticCandidates({ botId: scope.botId, query, visibility, signal: timeout }),
      new Promise<never>((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true })),
    ]);
    if (revision !== undefined && !cached && Array.isArray(refs)) {
      if (cache.size >= 64) cache.delete(cache.keys().next().value!);
      cache.set(key, { search: retriever.semanticCandidates, refs: refs.slice(0, 20).map(({ id, version }) => ({ id, version })) });
      turnCache.set(memories, cache);
    }
    return refs.slice(0, 20).flatMap(ref => memories.findMemories(scope.botId, ref.id)
      .filter(m => m.id === ref.id && m.botId === scope.botId && m.version === ref.version && (!visibility || m.visibility === visibility)));
  } catch {
    signal.throwIfAborted();
    return [];
  }
}

export async function recallMemories(retriever: MemoryRetriever, input: string, candidates: readonly Memory[], signal: AbortSignal, semantic: readonly Memory[] = []) {
  signal.throwIfAborted();
  const recalled = new Map<string, string>();
  if (!candidates.length && !semantic.length) return recalled;
  const selectIds = retriever.retrieveIds?.bind(retriever);
  const eligible = new Map<string, Pick<Memory, "id" | "text">>();
  for (const { id, text } of [...candidates, ...semantic]) {
    const key = selectIds ? id : text;
    if (!eligible.has(key)) eligible.set(key, { id, text });
  }
  const available = structuredClone(candidates);
  const selected = !candidates.length ? [] : await (selectIds ? selectIds(input, available, signal) : retriever.retrieve(input, available, signal));
  signal.throwIfAborted();
  if (!Array.isArray(selected)) throw new Error("Invalid memory selection");
  const keyOf = (entry: Memory) => selectIds ? entry.id : entry.text;
  const scores = new Map<string, number>();
  for (const ranking of [selected, semantic.map(keyOf)]) {
    [...new Set(ranking)].forEach((key, index) => scores.set(key, (scores.get(key) ?? 0) + 1 / (60 + index)));
  }
  const order = semantic.length ? [...candidates.filter(c => c.pinned).slice(0, 2).map(keyOf),
    ...[...scores.keys()].sort((a,b) => scores.get(b)! - scores.get(a)!)] : selected;
  for (const key of order) {
    const candidate = eligible.get(key);
    if (!candidate) continue;
    const text = memoryText(candidate.text);
    if (recalled.has(text)) continue;
    recalled.set(text, candidate.id);
    if (recalled.size === 5) break;
  }
  return recalled;
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const candidateLimit = 128; // Agent Core's memory ranking request accepts up to 128 documents.

export function searchCandidates(query: string, entries: Iterable<Memory>, botId: string, sharedOnly: boolean) {
  const phrase = normalize(query);
  const words = phrase.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [];
  const pairs = Array.from(phrase.matchAll(/(?=(\p{Script=Han}{2}))/gu), match => match[1]);
  const terms = [...new Set([...words, ...pairs])];
  const best: { entry: Memory; score: number }[] = [];
  function trim() {
    best.sort((a, b) => b.score - a.score);
    if (best.length > candidateLimit) best.length = candidateLimit;
  }
  for (const entry of entries) {
    if (entry.botId !== botId || (sharedOnly && entry.visibility !== "shared")) continue;
    const text = normalize([entry.text, ...entry.tags].join("\n"));
    const score = (text.includes(phrase) ? terms.length + 1 : 0) + terms.filter(term => text.includes(term)).length;
    if (!score) continue;
    best.push({ entry, score });
    if (best.length === candidateLimit * 2) trim();
  }
  trim();
  return best.map(({ entry }) => ({ ...entry, pinned: false }));
}
