import type { ExecutionRequest, ExecutionResult, Memory, Turn } from "@hyperbot/contracts";

export interface AgentRuntime {
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
}

export interface ContextCompressor {
  compact(history: readonly Turn[]): Turn[];
}

export interface MemoryStore {
  listMemories(botId: string, limit?: number): Memory[];
  addMemory(botId: string, text: string): Memory;
  deleteMemory(botId: string, memoryId: string): boolean;
}

export interface MemoryRetriever {
  retrieve(input: string, candidates: readonly Memory[]): string[];
}

export class RecentTurns implements ContextCompressor {
  compact(history: readonly Turn[]): Turn[] {
    const selected: Turn[] = [];
    let remaining = 12_000;
    for (const turn of history.slice(-8).reverse()) {
      const size = turn.input.length + turn.output.length;
      if (size > remaining) break;
      selected.push(turn);
      remaining -= size;
    }
    return selected.reverse();
  }
}

export class KeywordMemories implements MemoryRetriever {
  retrieve(input: string, candidates: readonly Memory[]): string[] {
    const normalizedInput = input.toLocaleLowerCase();
    const terms = Array.from(new Set(normalizedInput.match(/[\p{L}\p{N}]{2,}/gu) ?? []));
    return candidates
      .filter(({ text }) => {
        const normalizedMemory = text.toLocaleLowerCase();
        // Match words when delimited, and substrings for unsegmented text.
        return terms.some((term) => normalizedMemory.includes(term))
          || (normalizedMemory.length >= 2 && normalizedInput.includes(normalizedMemory));
      })
      .slice(0, 5)
      .map(({ text }) => text);
  }
}
