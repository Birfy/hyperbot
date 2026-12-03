import { agentServices, type CapturedMemoryChange, type MemoryCapture, type MemoryStore, type ModelBudgetGrant } from "@hyperbot/core";
import { pluginService, withDeadline, type BackgroundRunner, type HyperbotPlugin } from "@hyperbot/runtime";
import { isContextStrategy } from "./context.js";
import type { MemoryCaptureJob, RuntimeStore } from "@hyperbot/persistence";
import { eligibleStatements, safeMemoryReviewText } from "@hyperbot/persistence/memory-eligibility";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { agentStateChannelService } from "./agent-channel.js";

export type MemoryCaptureRunner = (options: {
  report(runId?: string): void;
  openBudget?(job: MemoryCaptureJob): { grant: ModelBudgetGrant; close(): void };
}) => BackgroundRunner;

export const memoryCaptureRunnerService = pluginService<MemoryCaptureRunner | null>("memory-capture-runner");

export const memoryCaptureRunnerPlugin: HyperbotPlugin = {
  id: memoryCaptureRunnerService.id, version: "1", provides: [memoryCaptureRunnerService],
  requires: [persistenceServices.store, persistenceServices.memories], optional: [agentServices.memoryCapture, agentStateChannelService],
  activate(host) {
    const capture = host.get(agentServices.memoryCapture);
    const memories = host.require(persistenceServices.memories);
    if (!capture || !memories.captureMemories) return host.provide(memoryCaptureRunnerService, null);
    const store = host.require(persistenceServices.store);
    let runner: BackgroundRunner | undefined;
    host.onDispose(() => runner?.stop());
    host.provide(memoryCaptureRunnerService, (options) => {
      if (runner) throw new Error("The profile already has a Bot memory capture runner");
      return runner = createMemoryCaptureRunner(store, memories, capture)(options);
    });
  },
};

export function createMemoryCaptureRunner(store: RuntimeStore, memories: MemoryStore, capture: MemoryCapture): MemoryCaptureRunner {
  return (options) => new MemoryCaptureQueue(store, memories, capture, options);
}

class MemoryCaptureQueue implements BackgroundRunner {
  private active?: Promise<void>;
  private readonly shutdown = new AbortController();

  constructor(private store: RuntimeStore, private memories: MemoryStore, private capture: MemoryCapture,
              private options: Parameters<MemoryCaptureRunner>[0]) {
    if (!isContextStrategy(capture) || typeof capture.extract !== "function" || !memories.captureMemories) {
      throw new Error("Memory capture requires a versioned extractor and an idempotent memory adapter");
    }
    store.configureMemoryCapture(capture);
  }

  start(): void {
    if (this.active || this.shutdown.signal.aborted) return;
    this.active = this.run();
  }

  private async run(): Promise<void> {
    while (!this.shutdown.signal.aborted) {
      // Subscribe before draining so a commit between the final claim and the wait is visible.
      const updated = this.store.eventUpdates.wait("memory-capture", this.shutdown.signal, 5_000, { unref: true });
      try { await this.process(); }
      catch { this.options.report(); }
      await updated;
    }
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
        const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(39_000)]);
        const budget = this.options.openBudget?.(job);
        try {
          const model = this.store.runModel(job.runId);
          const extracted = await withDeadline(Promise.resolve().then(() =>
            this.capture.extract(eligible.join("\n"), signal, model, budget?.grant)), signal);
          if (!Array.isArray(extracted)) throw new Error("Invalid memory capture result");
          const exact = [...new Set(eligible.filter((text) => extracted.includes(text)))].slice(0, 3);
          const provenance = { kind: "agent", userId: source.userId, runId: job.runId, actionId: null } as const;
          const mayWrite = () => this.store.ownsMemoryCapture(job) && !!this.store.memoryCaptureSource(job.runId);
          if (exact.length && mayWrite()) {
            const review = this.capture.review?.bind(this.capture);
            if (review && this.memories.reconcileCapturedMemories) {
              const changes: CapturedMemoryChange[] = [];
              for (const text of exact) {
                signal.throwIfAborted();
                if (!mayWrite()) break;
                if (this.memories.findMemories(source.botId, text).length) continue;
                const notes = (this.memories.recallCandidates?.(source.botId, text, 4, "private")
                  ?? this.memories.listMemories(source.botId, 8, "private"))
                  .filter((note) => note.botId === source.botId && note.visibility === "private"
                    && note.text.length <= 400 && safeMemoryReviewText(note.text)).slice(0, 8);
                if (!notes.length) {
                  changes.push({ text });
                  continue;
                }
                const result = await withDeadline(review(text, notes.map((note) => note.text), signal, model, budget?.grant), signal);
                if (result.kind === "add") changes.push({ text });
                if (result.kind === "replace") {
                  const candidate = notes[result.index];
                  if (!candidate) throw new Error("Invalid memory review target");
                  changes.push({ text, replace: { id: candidate.id, version: candidate.version } });
                }
              }
              signal.throwIfAborted();
              if (changes.length && mayWrite()) this.memories.reconcileCapturedMemories(source.botId, changes, provenance);
            } else {
              signal.throwIfAborted();
              this.memories.captureMemories!(source.botId, exact, provenance);
            }
          }
        } finally {
          budget?.close();
        }
      }
      this.store.finishMemoryCapture(job);
    } catch {
      if (this.shutdown.signal.aborted) this.store.finishMemoryCapture(job, 0);
      else {
        this.options.report(job.runId);
        this.store.finishMemoryCapture(job, job.attempts < 3 ? 5_000 * job.attempts : undefined);
      }
    }
  }
}
