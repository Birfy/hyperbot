import type { ExecutionRequest, ExecutionResult } from "@hyperbot/contracts";
import type { AgentRuntime, ContextCompressor, MemoryRetriever, MemoryStore } from "@hyperbot/core";
import type { Store } from "./store.js";

export class WorkerRuntime implements AgentRuntime {
  constructor(private baseUrl: URL, private token: string, private timeout = 95_000) {}

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const response = await fetch(new URL("/internal/v1/execute", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(this.timeout),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Worker returned HTTP ${response.status}`);
    }
    const result = await response.json() as Partial<ExecutionResult>;
    if (result?.protocol !== 1 || result.runId !== request.runId
      || typeof result.output !== "string" || !result.output.trim() || result.output.length > 64_000) {
      throw new Error("Invalid worker result");
    }
    return { protocol: 1, runId: result.runId, output: result.output };
  }
}

export class Queue {
  private draining?: Promise<void>;
  private stopping = false;

  constructor(
    private store: Store,
    private runtime: AgentRuntime,
    private compressor: ContextCompressor,
    private memories: MemoryStore,
    private retriever: MemoryRetriever,
    private report: (error: unknown) => void,
  ) {}

  wake(): void {
    if (this.stopping || this.draining) return;
    this.draining = this.drain().catch(this.report).finally(() => {
      this.draining = undefined;
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.draining;
  }

  private async drain(): Promise<void> {
    while (!this.stopping) {
      const run = this.store.claim();
      if (!run) return;

      let output: string;
      try {
        if (!this.store.canExecute(run.id)) {
          this.store.finish(run.id, "failed", null, "execution_authorization_revoked");
          continue;
        }
        const bot = this.store.getBot(run.botId);
        if (!bot) throw new Error("Bot unavailable");
        const result = await this.runtime.execute({
          protocol: 1, runId: run.id, bot, input: run.input,
          history: this.compressor.compact(this.store.turnsBefore(run)),
          memories: run.groupId ? [] : this.retriever.retrieve(run.input, this.memories.listMemories(bot.id, 100)),
          ...this.store.executionContext(run.id),
        });
        output = result.output;
      } catch (error) {
        this.report(error);
        this.store.finish(run.id, "failed", null, "execution_failed");
        continue;
      }
      this.store.finish(run.id, "succeeded", output, null);
    }
  }
}
