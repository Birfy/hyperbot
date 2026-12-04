import type { Memory, ToolDefinition } from "@hyperbot/contracts";
import type { BoundTool, MemoryRetriever, MemoryStore, ScopedToolProvider, ToolContext, ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";

export function memoryVisibility(store: RuntimeStore, scope: ToolScope) {
  const sharedOnly = !!scope.groupId || store.isTeamDraft(scope.runId) || !store.ownsBot(scope.botId, scope.userId);
  return sharedOnly ? "shared" : undefined;
}

export const memoryText = (text: string): string => text.slice(0, 1_000).toWellFormed();

export async function recallMemories(retriever: MemoryRetriever, input: string, candidates: readonly Memory[], signal: AbortSignal) {
  signal.throwIfAborted();
  const recalled = new Map<string, string>();
  if (!candidates.length) return recalled;
  const selectIds = retriever.retrieveIds?.bind(retriever);
  const eligible = new Map<string, Pick<Memory, "id" | "text">>();
  for (const { id, text } of candidates) {
    const key = selectIds ? id : text;
    if (!eligible.has(key)) eligible.set(key, { id, text });
  }
  const available = structuredClone(candidates);
  const selected = await (selectIds ? selectIds(input, available, signal) : retriever.retrieve(input, available, signal));
  signal.throwIfAborted();
  if (!Array.isArray(selected)) throw new Error("Invalid memory selection");
  for (const key of selected) {
    const candidate = eligible.get(key);
    if (!candidate) continue;
    const text = memoryText(candidate.text);
    if (recalled.has(text)) continue;
    recalled.set(text, candidate.id);
    if (recalled.size === 5) break;
  }
  return recalled;
}

const search = {
  name: "search_bot_memory", version: "1", effect: "read",
  description: "Search this Bot's saved memories across conversations. When the user refers to a previous preference, convention or agreement missing from context, search using distinctive terms and use relevant results. Current instructions take precedence. An empty matches list means no matching saved note.",
  parameters: { type: "object", additionalProperties: false, required: ["query"], properties: {
    query: { type: "string", minLength: 1, maxLength: 512, pattern: "\\S" },
    limit: { type: "integer", minimum: 1, maximum: 5 },
  } },
} satisfies ToolDefinition;

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const candidateLimit = 128; // Agent Core's memory ranking request accepts up to 128 documents.

function searchCandidates(query: string, entries: Iterable<Memory>, botId: string, sharedOnly: boolean) {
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

export class BotMemorySearch implements ScopedToolProvider {
  constructor(private store: RuntimeStore, private memories: MemoryStore, private retriever: MemoryRetriever) {}

  definitions(scope: ToolScope) {
    return (scope.conversationId || scope.groupId) && !scope.triggerSource
      ? [{ definition: search, binding: search.name }] : [];
  }

  async execute(_tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext) {
    const { botId, signal } = context;
    signal.throwIfAborted();
    const scope = this.store.toolScope(context.runId);
    if (!scope || scope.botId !== botId || !this.definitions(scope).length) throw new Error("Bot memory search unavailable");
    const query = typeof parameters.query === "string" ? parameters.query.trim() : "";
    const limit = parameters.limit ?? 3;
    if (!query || query.length > 512 || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 5) {
      throw new Error("Invalid Bot memory query");
    }
    const visibility = memoryVisibility(this.store, scope);
    const entries = this.memories.iterateMemories?.(botId, visibility) ?? this.memories.listMemories(botId, Number.MAX_SAFE_INTEGER, visibility);
    const candidates = searchCandidates(query, entries, botId, visibility === "shared");
    const versions = new Map(candidates.map(entry => [entry.id, entry.version]));
    const ranked = await recallMemories(this.retriever, query, candidates, signal);
    const currentScope = this.store.toolScope(context.runId);
    if (!currentScope || currentScope.botId !== botId) throw new Error("Bot memory search unavailable");
    const currentVisibility = memoryVisibility(this.store, currentScope);
    const matches = [];
    for (const [text, id] of ranked) {
      const current = this.memories.findMemories(botId, id).find(entry => entry.botId === botId && entry.id === id && entry.version === versions.get(id)
        && (!currentVisibility || entry.visibility === currentVisibility) && memoryText(entry.text) === text);
      if (current) matches.push({ id, version: current.version, text });
      if (matches.length === limit) break;
    }
    return { content: JSON.stringify({ matches }), memoryReferences: matches };
  }
}
