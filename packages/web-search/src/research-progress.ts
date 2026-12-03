import type { WebSearchReply } from "./service.js";

const retentionMs = 15 * 60_000;
const maxRuns = 256;

export interface ResearchProgress {
  searches: Map<string, Promise<WebSearchReply>>;
  pages: Map<string, Promise<{ status: "ok" | "unavailable"; reason?: string | null; httpStatus?: number | null; url: string; title: string; text: string; truncated: boolean }>>;
  evidence: Set<string>;
  sources: Set<string>;
  updatedAt: number;
}

// Keep recent evidence available for reuse even when a run has no retrieval quota.
export function trimResearchCache(cache: { size: number; keys(): IterableIterator<string>; delete(key: string): boolean }, size: number) {
  for (const key of cache.keys()) {
    if (cache.size <= size) break;
    cache.delete(key);
  }
}

export class ResearchSessions {
  private readonly runs = new Map<string, ResearchProgress>();

  forRun(runId: string): ResearchProgress {
    const now = Date.now();
    const cached = this.runs.get(runId);
    this.runs.delete(runId);
    for (const [id, progress] of this.runs) {
      if (now - progress.updatedAt <= retentionMs && this.runs.size < maxRuns) break;
      this.runs.delete(id);
    }
    const progress: ResearchProgress = cached && now - cached.updatedAt <= retentionMs
      ? cached : { searches: new Map(), pages: new Map(), evidence: new Set(), sources: new Set(), updatedAt: now };
    progress.updatedAt = now;
    this.runs.set(runId, progress);
    return progress;
  }
}
