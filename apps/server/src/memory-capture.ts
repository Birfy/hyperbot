import type { BotModel } from "@hyperbot/contracts";
import type { MemoryCapture, MemoryStore } from "@hyperbot/core";
import { withDeadline } from "./async.js";
import { isContextStrategy } from "./context.js";
import type { WorkerRuntime } from "./runtime.js";
import type { MemoryCaptureJob, Store } from "./store.js";

const durable = /^(?:I (?:always |generally |usually )?(?:prefer|like|avoid|use)\b|my (?:default|usual|preferred)\b|我(?:平时|通常|一直|一般|默认|向来|一贯)?(?:偏好|更喜欢|喜欢|习惯|优先用|默认用))/iu;
const sensitive = /(?:api[ _-]?key|secret|password|passphrase|access[ _-]?token|private[ _-]?key|验证码|密钥|密码|令牌|\b(?:gh[pousr]_|sk-|ak_)[\w-]{8,}|[\p{L}\p{N}_-]{40,}|\x60{3})/iu;

export function eligibleStatements(message: string): string[] {
  if (message.length > 2_000 || sensitive.test(message) || /\[HX-/i.test(message)) return [];
  return message.split(/(?<=[。！？.!?])(?:\s+|(?=[\p{Script=Han}]))|\r?\n/u).map((text) => text.trim())
    .filter((text) => text.length <= 400 && durable.test(text) && !/[?？]/u.test(text)).slice(0, 5);
}

/** Uses an isolated, tool-free Agent Core invocation for classification. */
export class AgentCoreMemoryCapture implements MemoryCapture {
  readonly id = "agent-core-memory-capture";
  readonly version = "1";

  constructor(private runtime: Pick<WorkerRuntime, "extractMemory">) {}

  async extract(message: string, signal?: AbortSignal, model?: BotModel): Promise<string[]> {
    const statements = message.split("\n");
    return (await this.runtime.extractMemory(statements, signal, model)).map((index) => statements[index]);
  }
}

export class MemoryCaptureQueue {
  private active?: Promise<void>;
  private readonly shutdown = new AbortController();

  constructor(private store: Store, private memories: MemoryStore, private capture: MemoryCapture,
              private report: (runId?: string) => void) {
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
        const extracted = await withDeadline(Promise.resolve(this.capture.extract(eligible.join("\n"), signal,
          this.store.runModel(job.runId))), signal);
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
