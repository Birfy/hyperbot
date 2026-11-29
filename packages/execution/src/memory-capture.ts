import { agentServices, type MemoryCapture, type MemoryStore, type ModelBudgetGrant } from "@hyperbot/core";
import { pluginService, withDeadline, type BackgroundRunner, type HyperbotPlugin } from "@hyperbot/runtime";
import { isContextStrategy } from "./context.js";
import type { MemoryCaptureJob, RuntimeStore } from "@hyperbot/persistence";
import { eligibleStatements } from "@hyperbot/persistence/memory-eligibility";
import { persistenceServices } from "@hyperbot/persistence";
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
        const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30_000)]);
        const budget = this.options.openBudget?.(job);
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
        this.options.report(job.runId);
        this.store.finishMemoryCapture(job, job.attempts < 3 ? 5_000 * job.attempts : undefined);
      }
    }
  }
}
