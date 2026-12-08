import { memoryText, recallMemories, searchCandidates, semanticHits } from "@hyperbot/memory";
import type { ToolDefinition } from "@hyperbot/contracts";
import type { BoundTool, MemoryRetriever, MemoryStore, ScopedToolProvider, ToolContext, ToolScope } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";

export function memoryVisibility(store: RuntimeStore, scope: ToolScope) {
  const sharedOnly = !!scope.groupId || store.isTeamDraft(scope.runId) || !store.ownsBot(scope.botId, scope.userId);
  return sharedOnly ? "shared" : undefined;
}

const search = {
  name: "search_bot_memory", version: "1", effect: "read",
  description: "Search this Bot's saved memories across conversations. When the user refers to a previous preference, convention or agreement missing from context, search using distinctive terms and use relevant results. Current instructions take precedence. An empty matches list means no matching saved note.",
  parameters: { type: "object", additionalProperties: false, required: ["query"], properties: {
    query: { type: "string", minLength: 1, maxLength: 512, pattern: "\\S" },
    limit: { type: "integer", minimum: 1, maximum: 5 },
  } },
} satisfies ToolDefinition;

const detail = {
  name: "read_bot_memory", effect: "read", version: "1",
  description: "Inspect one current Bot memory and its revision provenance by ID from search_bot_memory.",
  parameters: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 128 } },
    required: ["id"], additionalProperties: false },
} satisfies ToolDefinition;

export class BotMemorySearch implements ScopedToolProvider {
  constructor(private store: RuntimeStore, private memories: MemoryStore, private retriever: MemoryRetriever) {}

  definitions(scope: ToolScope) {
    // Dedicated host executions have no Hyperbot conversation; still mount search when owned.
    if (!(scope.conversationId || scope.groupId || scope.hostExecution) || scope.triggerSource) return [];
    const detailAllowed = !!(scope.conversationId || scope.hostExecution) && !scope.groupId
      && !this.store.isTeamDraft(scope.runId) && this.store.ownsBot(scope.botId, scope.userId);
    return (detailAllowed ? [search, detail] : [search]).map(definition => ({ definition, binding: definition.name }));
  }

  async execute(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext) {
    const { botId, signal } = context;
    signal.throwIfAborted();
    const scope = this.store.toolScope(context.runId);
    if (!scope || scope.botId !== botId || !this.definitions(scope).length) throw new Error("Bot memory search unavailable");
    if (tool?.definition?.name === detail.name) {
      if (!this.definitions(scope).some(t => t.binding === detail.name)) throw new Error("Owner access required");
      const note = this.memories.findMemories(botId, String(parameters.id)).find(m => m.id === parameters.id && m.botId === botId);
      if (!note) return { content: "Memory unavailable" };
      const ref = { id: note.id, version: note.version, text: memoryText(note.text) };
      return { content: JSON.stringify({ ...ref, revisions: this.memories.memoryHistory(botId, note.id).slice(-10) }), memoryReferences: [ref] };
    }
    const query = typeof parameters.query === "string" ? parameters.query.trim() : "";
    const limit = parameters.limit ?? 3;
    if (!query || query.length > 512 || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 5) {
      throw new Error("Invalid Bot memory query");
    }
    const visibility = memoryVisibility(this.store, scope);
    const entries = this.memories.searchMemories?.(botId, query, visibility) ?? this.memories.iterateMemories?.(botId, visibility) ?? this.memories.listMemories(botId, Number.MAX_SAFE_INTEGER, visibility);
    const candidates = searchCandidates(query, entries, botId, visibility === "shared");
    const semantic = await semanticHits(this.retriever, this.memories, scope, query, visibility, signal);
    const versions = new Map([...candidates, ...semantic].map(entry => [entry.id, entry.version]));
    const ranked = await recallMemories(this.retriever, query, candidates, signal, semantic);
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
