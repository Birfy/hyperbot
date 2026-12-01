import type { WebSearchReply } from "./service.js";

const retentionMs = 15 * 60_000;
const maxRuns = 256;

export interface ResearchProgress {
  searches: Map<string, Promise<WebSearchReply>>;
  pages: Map<string, Promise<{ status: "ok" | "unavailable"; url: string; title: string; text: string; truncated: boolean; resultId?: string }>>;
  sources: Set<string>;
  updatedAt: number;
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
      ? cached : { searches: new Map(), pages: new Map(), sources: new Set(), updatedAt: now };
    progress.updatedAt = now;
    this.runs.set(runId, progress);
    return progress;
  }
}
