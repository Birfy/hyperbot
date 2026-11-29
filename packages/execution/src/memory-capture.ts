import type { MemoryCapture, MemoryStore } from "@hyperbot/core";
import { withDeadline } from "@hyperbot/runtime";
import { isContextStrategy } from "./context.js";
import type { MemoryCaptureJob, Store } from "@hyperbot/persistence/store";

import type { AgentStateBridge } from "./agent-state.js";
import { eligibleStatements } from "@hyperbot/persistence/memory-eligibility";

export class MemoryCaptureQueue {
  private active?: Promise<void>;
  private readonly shutdown = new AbortController();

  constructor(private store: Store, private memories: MemoryStore, private capture: MemoryCapture,
              private report: (runId?: string) => void, private agentState?: AgentStateBridge) {
    if (!isContextStrategy(capture) || typeof capture.extract !== "function" || !memories.captureMemories) {
      throw new Error("Memory capture requires a versioned extractor and an idempotent memory adapter");
    }
    store.configureMemoryCapture(capture);
  }

  wake(): void {
    if (this.active || this.shutdown.signal.aborted) return;
    this.active = Promise.resolve().then(() => this.process()).catch(() => this.report()).finally(() => { this.active = undefined; });
  }

  async stop(): Promise<void> {
    this.shutdown.abort();
    await this.active;
  }

  private async process(): Promise<void> {
    while (!this.shutdown.signal.aborted) {
      const job = this.store.claimMemoryCapture();
      if (!job) return;
      await this.captureJob(job);
    }
  }

  private async captureJob(job: MemoryCaptureJob): Promise<void> {
    try {
      const source = this.store.memoryCaptureSource(job.runId);
      const eligible = source ? eligibleStatements(source.message) : [];
      if (source && eligible.length) {
        const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30_000)]);
        const budget = this.agentState?.openBudget({ job });
        const extracted = await withDeadline(Promise.resolve().then(() => this.capture.extract(eligible.join("\n"), signal,
          this.store.runModel(job.runId), budget?.grant)), signal).finally(() => budget?.close());
        signal.throwIfAborted();
        if (!Array.isArray(extracted)) throw new Error("Invalid memory capture result");
        const exact = eligible.filter((text) => extracted.includes(text)).slice(0, 3);
        if (exact.length && this.store.ownsMemoryCapture(job) && this.store.memoryCaptureSource(job.runId)) {
          this.memories.captureMemories!(source.botId, exact, {
            kind: "agent", userId: source.userId, runId: job.runId, actionId: null,
          });
        }
      }
      this.store.finishMemoryCapture(job);
    } catch {
      if (this.shutdown.signal.aborted) this.store.finishMemoryCapture(job, 0);
      else {
        this.report(job.runId);
        this.store.finishMemoryCapture(job, job.attempts < 3 ? 5_000 * job.attempts : undefined);
      }
    }
  }
}
