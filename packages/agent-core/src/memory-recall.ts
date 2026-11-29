import type { Memory } from "@hyperbot/contracts";
import { KeywordMemories, type AgentCoreRuntime, type MemoryRetriever } from "@hyperbot/core";

export class AgentCoreMemoryRecall implements MemoryRetriever {
  readonly implementation = { id: "agent-core-bm25", version: "1" };
  private readonly keywords = new KeywordMemories();

  constructor(private readonly runtime: Pick<AgentCoreRuntime, "rankMemory">) {}

  async retrieveIds(input: string, candidates: readonly Memory[], signal?: AbortSignal): Promise<string[]> {
    const pinned = candidates.filter(({ pinned }) => pinned).slice(0, 2);
    const eligible = candidates.filter((entry) => !pinned.includes(entry)).slice(0, 128);
    if (!eligible.length) return pinned.map(({ id }) => id);
    if (!this.runtime.rankMemory) throw new Error("Runtime does not provide Agent Core memory recall");
    const query = input.normalize("NFKC").slice(0, 8_192).toWellFormed();
    const documents = eligible.map(({ text, tags }) => [text, ...tags].join(" ").normalize("NFKC").slice(0, 1_536).toWellFormed());
    const ranked = await this.runtime.rankMemory(query, documents, signal);
    // Preserve literal matching when the native tokenizer has no overlap, including other writing systems.
    if (!ranked.length) return this.keywords.retrieveIds(input, candidates);
    return [...pinned.map(({ id }) => id), ...ranked.map((index) => eligible[index].id)];
  }

  async retrieve(input: string, candidates: readonly Memory[], signal?: AbortSignal): Promise<string[]> {
    const texts = new Map(candidates.map(({ id, text }) => [id, text]));
    return (await this.retrieveIds(input, candidates, signal)).slice(0, 5).map((id) => texts.get(id)!);
  }
}
