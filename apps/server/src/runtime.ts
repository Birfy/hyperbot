import type { Artifact, ExecutionRequest, ExecutionResult, Run, ToolDefinition, WorkerToolCall, WorkerToolReply } from "@hyperbot/contracts";
import type { AgentRuntime, ArtifactStore, ContextCompressor, MemoryRetriever, MemoryStore, ToolResult } from "@hyperbot/core";
import type { Store } from "./store.js";
import type { ToolCallRecord, ToolPause } from "./tool-store.js";
import type { ToolRegistry } from "./tools.js";

class ContinuationUnavailable extends Error {}
class UnknownToolOutcome extends Error {}

export class WorkerRuntime implements AgentRuntime {
  constructor(private baseUrl: URL, private token: string, private timeout = 95_000) {}

  execute(request: ExecutionRequest): Promise<ExecutionResult> {
    return this.step("execute", request);
  }

  resume(runId: string, continuation: string, replies: WorkerToolReply[]): Promise<ExecutionResult> {
    return this.step("resume", { protocol: 1, runId, continuation, replies });
  }

  async discard(runId: string, continuation: string): Promise<void> {
    const response = await this.send("discard", { protocol: 1, runId, continuation });
    await response.body?.cancel();
  }

  async cancel(runId: string): Promise<void> {
    const response = await this.send("cancel", { protocol: 1, runId });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Worker cancellation failed with HTTP ${response.status}`);
  }

  private async step<T extends { runId: string }>(path: string, request: T): Promise<ExecutionResult> {
    const response = await this.send(path, request);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 410) throw new ContinuationUnavailable();
      throw new Error(`Worker returned HTTP ${response.status}`);
    }
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || !("protocol" in result) || result.protocol !== 1
      || !("runId" in result) || result.runId !== request.runId) throw new Error("Invalid worker result");
    if ("output" in result && typeof result.output === "string" && result.output.trim() && result.output.length <= 64_000) {
      return { protocol: 1, runId: result.runId, output: result.output };
    }
    if ("continuation" in result && typeof result.continuation === "string" && /^[a-f0-9]{32}$/.test(result.continuation)
      && "tools" in result && Array.isArray(result.tools) && result.tools.length >= 1 && result.tools.length <= 16
      && result.tools.every(validWorkerCall)) {
      return { protocol: 1, runId: result.runId, continuation: result.continuation, tools: result.tools };
    }
    throw new Error("Invalid worker result");
  }

  private send(path: string, body: object): Promise<Response> {
    return fetch(new URL(`/internal/v1/${path}`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(path === "discard" || path === "cancel" ? 2_000 : this.timeout),
      redirect: "error",
    });
  }
}

function validWorkerCall(value: unknown): value is WorkerToolCall {
  if (!value || typeof value !== "object") return false;
  const text = (name: string, max: number) => {
    const item: unknown = Reflect.get(value, name);
    return typeof item === "string" && item.length > 0 && item.length <= max;
  };
  const params: unknown = Reflect.get(value, "parameters");
  return text("name", 64) && text("callId", 128) && text("interruptId", 128)
    && !!params && typeof params === "object" && !Array.isArray(params);
}

export class Queue {
  private draining?: Promise<void>;
  private stopping = false;
  private readonly offered = new Map<string, ReadonlyMap<string, ToolDefinition>>();
  private readonly active = new Map<string, AbortController>();

  constructor(
    private store: Store,
    private runtime: AgentRuntime,
    private compressor: ContextCompressor,
    private memories: MemoryStore,
    private retriever: MemoryRetriever,
    private report: (error: unknown) => void,
    private registry: ToolRegistry,
    private artifacts: ArtifactStore,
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

  cancel(runId: string, pause?: ToolPause): void {
    this.active.get(runId)?.abort();
    this.offered.delete(runId);
    if (this.runtime.cancel) void this.runtime.cancel(runId).catch(this.report);
    else if (pause) void this.discard(runId, pause.continuation);
    this.wake();
  }

  private async drain(): Promise<void> {
    while (!this.stopping) {
      for (const pause of this.store.expireToolPauses(Date.now())) {
        this.offered.delete(pause.runId);
        await this.discard(pause.runId, pause.continuation);
      }
      const run = this.store.claim();
      if (!run) return;
      const control = new AbortController();
      this.active.set(run.id, control);
      const pause = this.store.tools.pause(run.id);
      let continuation = pause?.continuation;
      try {
        if (!this.store.canExecute(run.id)) {
          this.store.finish(run.id, "failed", null, "execution_authorization_revoked");
          this.offered.delete(run.id);
          await this.discard(run.id, continuation);
          continue;
        }
        const result = pause ? await this.resume(run, pause, control.signal) : await this.execute(run);
        if (control.signal.aborted) {
          if ("tools" in result) await this.discard(run.id, result.continuation);
          continue;
        }
        if ("tools" in result) {
          continuation = result.continuation;
          const granted = this.store.tools.enabled(run.botId);
          const allowed = this.offered.get(run.id);
          this.store.startToolPause(run.id, continuation, result.tools.map((call) => {
            const definition = allowed?.get(call.name);
            const valid = definition?.version === this.registry.validated(call.name, call.parameters)?.version
              && granted.has(call.name);
            return { ...call, definition: valid ? definition : undefined };
          }), Date.now() + 20 * 60_000);
        } else {
          this.store.finish(run.id, "succeeded", result.output, null);
          this.offered.delete(run.id);
        }
      } catch (error) {
        if (control.signal.aborted) continue;
        const interrupted = error instanceof ContinuationUnavailable || error instanceof UnknownToolOutcome;
        this.report(error);
        this.store.finish(run.id, interrupted ? "interrupted" : "failed", null,
          error instanceof UnknownToolOutcome ? "tool_outcome_unknown" : error instanceof ContinuationUnavailable
            ? "continuation_unavailable" : "execution_failed");
        this.offered.delete(run.id);
        await this.discard(run.id, continuation);
      } finally {
        this.active.delete(run.id);
      }
    }
  }

  private execute(run: Run): Promise<ExecutionResult> {
    const bot = this.store.getBot(run.botId);
    if (!bot) throw new Error("Bot unavailable");
    const enabled = this.store.tools.enabled(bot.id);
    const tools = this.runtime.resume ? this.registry.definitions().filter(({ name }) => enabled.has(name)) : [];
    if (tools.length) this.offered.set(run.id, new Map(tools.map((tool) => [tool.name, tool])));
    return this.runtime.execute({
      protocol: 1, runId: run.id, bot, input: run.input,
      history: this.compressor.compact(this.store.turnsBefore(run)),
      memories: run.groupId ? [] : this.retriever.retrieve(run.input, this.memories.listMemories(bot.id, 100)),
      ...this.store.executionContext(run.id), ...(tools.length ? { tools } : {}),
    });
  }

  private async resume(run: Run, pause: ToolPause, control: AbortSignal): Promise<ExecutionResult> {
    if (!this.runtime.resume || !this.offered.has(run.id)) throw new ContinuationUnavailable();
    for (const call of this.store.tools.calls(pause)) {
      control.throwIfAborted();
      if (call.status === "ready") await this.executeTool(run, call, control);
    }
    const replies = this.store.tools.calls(pause).map(({ status, interruptId, content }) => ({
      interruptId, ok: status === "complete", content: content ?? "The tool did not complete.",
    }));
    control.throwIfAborted();
    if (!this.store.canExecute(run.id)) throw new ContinuationUnavailable();
    this.store.tools.clearPause(run.id);
    return this.runtime.resume(run.id, pause.continuation, replies);
  }

  private async executeTool(run: Run, call: ToolCallRecord, control: AbortSignal): Promise<void> {
    const definition = this.registry.validated(call.name, call.parameters);
    const signal = AbortSignal.any([control, AbortSignal.timeout(25_000)]);
    const context = this.store.toolContext(run.id, call.id, signal);
    if (!this.store.tools.beginCall(call.id)) throw new Error("Tool was already claimed");
    const stillAllowed = context && this.store.tools.enabled(run.botId).has(call.name)
      && definition?.version === call.version && definition.effect !== "user_input";
    if (!stillAllowed) {
      this.store.finishTool(call.id, "failed", "Tool permission was removed.");
      return;
    }
    try {
      const result = await withDeadline(this.registry.execute(call.name, call.parameters, context), signal);
      signal.throwIfAborted();
      if (!this.store.toolContext(run.id, call.id, signal)) throw new Error("Run permission was removed");
      const artifact = result.artifact && this.saveArtifact(run, call.id, result.artifact);
      const content = artifact ? `${result.content} Artifact ID: ${artifact.id}` : result.content;
      this.store.finishTool(call.id, "complete", content.slice(0, 8192).toWellFormed(), artifact);
    } catch (error) {
      if (definition.effect === "write") {
        this.store.finishTool(call.id, "unknown", "The tool outcome is unknown. Do not retry automatically.");
        throw new UnknownToolOutcome();
      }
      this.report(error);
      this.store.finishTool(call.id, "failed", "The tool could not complete.");
    }
  }

  private saveArtifact(run: Run, id: string, value: NonNullable<ToolResult["artifact"]>): Artifact {
    const name = value.name.trim();
    if (!name || name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name) || (value.mediaType !== "text/plain" && value.mediaType !== "text/markdown")) {
      throw new Error("Invalid artifact metadata");
    }
    const bytes = Buffer.from(value.text, "utf8");
    if (bytes.byteLength > 100_000) throw new Error("Artifact is too large");
    this.artifacts.put(id, bytes);
    return { id, runId: run.id, groupId: run.groupId, name, mediaType: value.mediaType, size: bytes.byteLength,
      createdAt: new Date().toISOString(), published: false };
  }

  private async discard(id: string, continuation?: string): Promise<void> {
    if (!continuation || !this.runtime.discard) return;
    try {
      await this.runtime.discard(id, continuation);
    } catch (error) {
      this.report(error);
    }
  }
}

async function withDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
