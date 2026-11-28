import type { Artifact, ExecutionRequest, ExecutionResult, Run, WorkerToolCall, WorkerToolReply } from "@hyperbot/contracts";
import type { AgentRuntime, ArtifactStore, ExecutionTarget, MemoryRetriever, MemoryStore, ToolResult } from "@hyperbot/core";
import { maxDesktopArtifactBytes } from "@hyperbot/core";
import { withDeadline } from "./async.js";
import type { ContextBuilder } from "./context.js";
import type { AgentStateBridge } from "./agent-state.js";
import type { ClaimedRun, Store } from "./store.js";
import type { ToolCallRecord, ToolPause } from "./tool-store.js";
import type { ToolOffer, ToolRegistry } from "./tools.js";
import { validComputerFrame } from "./computer-frame.js";
import { runMemoryCommand } from "./memory-tools.js";
import { disabledRunCode } from "./features.js";

const WORKER_STREAM = "application/x-ndjson";

class ContinuationUnavailable extends Error {}
class UnknownToolOutcome extends Error {}
class WorkerUnavailable extends Error {}
class WorkerInterrupted extends Error {
  constructor(readonly code: "worker_disconnected" | "worker_timeout", cause?: unknown) {
    super(code, { cause });
  }
}

export class WorkerRuntime implements AgentRuntime {
  constructor(private baseUrl: URL, private token: string, private timeout = 95_000) {}

  async workerId(): Promise<string | null> {
    try {
      const response = await fetch(new URL("/internal/v1/health", this.baseUrl), {
        headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(1_200), redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const state = await response.json() as { protocol?: number; workerId?: unknown } | null;
      return state?.protocol === 1 && typeof state.workerId === "string" && /^[a-f0-9]{32}$/.test(state.workerId) ? state.workerId : null;
    } catch {
      return null;
    }
  }

  execute(request: ExecutionRequest, target?: ExecutionTarget): Promise<ExecutionResult> {
    return this.step("execute", request, target);
  }

  resume(runId: string, continuation: string, replies: WorkerToolReply[], target?: ExecutionTarget): Promise<ExecutionResult> {
    return this.step("resume", { protocol: 1, runId, continuation, replies,
      ...(target?.nativeResume ? { persistent: target.nativeResume } : {}) }, target);
  }

  async validateContinuation(runId: string, continuation: string, workerId?: string, target?: ExecutionTarget): Promise<void> {
    const body = { protocol: 1, runId, continuation, ...(target?.nativeResume ? { persistent: target.nativeResume } : {}) };
    const response = await this.send("continuation", body, workerId, target?.executionId);
    await this.check(response);
    await response.body?.cancel();
  }

  async discard(runId: string, continuation: string, workerId?: string): Promise<void> {
    const response = await this.send("discard", { protocol: 1, runId, continuation }, workerId);
    await response.body?.cancel();
  }

  async cancel(runId: string, workerId?: string): Promise<void> {
    const response = await this.send("cancel", { protocol: 1, runId }, workerId);
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Worker cancellation failed with HTTP ${response.status}`);
  }

  private async check(response: Response): Promise<void> {
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 503) throw new WorkerUnavailable();
      if (response.status === 504) throw new WorkerInterrupted("worker_timeout");
      if (response.status === 410) throw new ContinuationUnavailable();
      throw new Error(`Worker returned HTTP ${response.status}`);
    }
  }

  private async step<T extends { runId: string }>(path: "execute" | "resume", request: T, target?: ExecutionTarget): Promise<ExecutionResult> {
    const response = await this.send(path, request, target?.workerId, target?.executionId, !!target?.onOutput);
    await this.check(response);
    const result: unknown = response.headers.get("content-type")?.split(";", 1)[0]?.trim() === WORKER_STREAM
      ? await this.readStream(response, target?.onOutput)
      : await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) throw error;
        throw new WorkerInterrupted(transportCode(error), error);
      });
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

  private async readStream(response: Response, onOutput?: ExecutionTarget["onOutput"]): Promise<unknown> {
    if (!response.body) throw new WorkerInterrupted("worker_disconnected");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((error: unknown) => {
          throw new WorkerInterrupted(transportCode(error), error);
        });
        if (done) throw new WorkerInterrupted("worker_disconnected");
        const lines = (pending + value).split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > 2_100_000) throw new Error("Worker stream record too large");
        for (const line of lines) {
          if (line.length > 2_100_000) throw new Error("Worker stream record too large");
          const frame = JSON.parse(line) as { type?: string; text?: unknown; status?: number } | null;
          if (frame?.type === "result") return frame;
          if (frame?.type === "error") {
            if (frame.status === 410) throw new ContinuationUnavailable();
            if (frame.status === 504) throw new WorkerInterrupted("worker_timeout");
            throw new Error(`Accepted Worker execution failed with status ${frame.status}`);
          }
          if (frame?.type !== "output" || typeof frame.text !== "string") throw new Error("Invalid Worker stream record");
          if (frame.text) onOutput?.(frame.text);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async send(path: string, body: object, workerId?: string, executionId?: string, streaming = false): Promise<Response> {
    const headers = new Headers({ "content-type": "application/json", authorization: `Bearer ${this.token}` });
    if (streaming) headers.set("accept", WORKER_STREAM);
    if (workerId) headers.set("x-hyperbot-worker-id", workerId);
    if (executionId) headers.set("x-hyperbot-execution-id", executionId);
    const json = JSON.stringify(body);
    try {
      return await fetch(new URL(`/internal/v1/${path}`, this.baseUrl), {
        method: "POST", headers, body: json, redirect: "error",
        signal: AbortSignal.timeout(path === "execute" || path === "resume" ? this.timeout : path === "continuation" && executionId ? 8_000 : 2_000),
      });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause instanceof Error && "code" in cause && cause.code === "ECONNREFUSED") throw new WorkerUnavailable();
      throw new WorkerInterrupted(transportCode(error), error);
    }
  }
}

function transportCode(error: unknown): "worker_disconnected" | "worker_timeout" {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "worker_timeout" : "worker_disconnected";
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
  private scheduled?: Promise<void>;
  private wakeRequested = false;
  private stopping = false;
  private retryAfter = 0;
  private readonly offered = new Map<string, ReadonlyMap<string, ToolOffer>>();
  private readonly active = new Map<string, { control: AbortController; done: Promise<void>; workerId?: string }>();
  private readonly controls = new Set<Promise<void>>();

  constructor(
    private store: Store,
    private runtime: AgentRuntime,
    private contexts: ContextBuilder,
    private memories: MemoryStore | undefined,
    private retriever: MemoryRetriever,
    private report: (error: unknown, runId?: string, code?: string) => void,
    private registry: ToolRegistry,
    private artifacts: ArtifactStore,
    private concurrency = 2,
    private agentState?: AgentStateBridge,
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      throw new Error("HYPERBOT_MAX_ACTIVE_RUNS must be an integer from 1 to 16");
    }
  }

  wake(): void {
    if (this.stopping) return;
    if (this.scheduled) {
      this.wakeRequested = true;
      return;
    }
    this.scheduled = Promise.resolve().then(() => this.dispatch()).catch((error: unknown) => this.report(error)).finally(() => {
      this.scheduled = undefined;
      if (this.wakeRequested) {
        this.wakeRequested = false;
        this.wake();
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.scheduled;
    await Promise.all([...this.active.values()].map(({ done }) => done));
    await Promise.all(this.controls);
  }

  async health() {
    const available = this.runtime.workerId ? !!await this.runtime.workerId() : true;
    return { status: available ? "ready" as const : "worker_unavailable" as const,
      queue: { active: this.active.size, limit: this.concurrency, ...this.store.queueState() } };
  }

  cancel(runId: string, pause?: ToolPause): void {
    const active = this.active.get(runId);
    active?.control.abort();
    this.offered.delete(runId);
    if (this.runtime.cancel && (active || pause)) {
      this.trackControl(runId, this.runtime.cancel(runId, active?.workerId ?? pause?.workerId ?? undefined));
    } else if (pause) this.trackControl(runId, this.discard(runId, pause.continuation, pause.workerId ?? undefined));
    this.wake();
  }

  private trackControl(runId: string, work: Promise<void>): void {
    const pending = work.catch((error: unknown) => this.report(error, runId)).finally(() => { this.controls.delete(pending); });
    this.controls.add(pending);
  }

  private async dispatch(): Promise<void> {
    if (this.stopping || (this.agentState && !this.agentState.ready()) || !this.store.hasOutstandingWork()) return;
    for (const pause of this.store.expireToolPauses(Date.now())) {
      this.offered.delete(pause.runId);
      this.trackControl(pause.runId, this.discard(pause.runId, pause.continuation, pause.workerId ?? undefined));
    }
    if (Date.now() < this.retryAfter || this.active.size >= this.concurrency) return;
    const workerId = this.runtime.workerId ? await this.runtime.workerId() : undefined;
    if (this.stopping || workerId === null || Date.now() < this.retryAfter) return;
    if (workerId) {
      for (const runId of this.store.interruptLostContinuations(workerId)) this.offered.delete(runId);
    }
    while (this.active.size < this.concurrency) {
      const run = this.store.claim(workerId);
      if (!run) return;
      const control = new AbortController();
      const done = Promise.resolve().then(() => this.process(run, control.signal)).finally(() => {
        try { this.store.releaseRunLease(run); }
        finally {
          this.active.delete(run.id);
          this.wake();
        }
      }).catch((error: unknown) => this.report(error, run.id));
      this.active.set(run.id, { control, done, workerId });
    }
  }

  private async process(run: ClaimedRun, signal: AbortSignal): Promise<void> {
    const pause = this.store.tools.pause(run.id);
    const target: ExecutionTarget = {
      executionId: run.leaseId, workerId: run.workerId,
      onOutput: (text) => {
        if (!signal.aborted) this.store.appendRunOutput(run, text);
      },
    };
    let continuation = pause?.continuation;
    try {
      if (signal.aborted) return;
      const disabled = this.store.disabledRunFeature(run.id);
      if (disabled || !this.store.canExecute(run.id)) {
        this.store.finish(run.id, disabled ? "interrupted" : "failed", null,
          disabled ? disabledRunCode(disabled) : "execution_authorization_revoked");
        this.offered.delete(run.id);
        await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
        return;
      }
      const scope = this.store.toolScope(run.id);
      const answer = !pause && scope ? runMemoryCommand(this.memories, scope, run.input) : undefined;
      if (answer !== undefined) {
        this.store.finish(run.id, "succeeded", answer, null, { memoryCommand: true });
        return;
      }
      const result = pause ? await this.resume(run, pause, signal, target) : await this.execute(run, target, signal);
      if (!result) {
        this.offered.delete(run.id);
        return;
      }
      if (signal.aborted) {
        if ("tools" in result) await this.discard(run.id, result.continuation, run.workerId);
        return;
      }
      if ("tools" in result) {
        continuation = result.continuation;
        const allowed = this.offered.get(run.id);
        const current = this.currentTools(run);
        this.store.startToolPause(run.id, continuation, result.tools.map((call) => {
          const offer = allowed?.get(call.name);
          const definition = offer && current.some((tool) => tool.definition.name === call.name
            && tool.definition.version === offer.definition.version && tool.binding === offer.binding)
            && this.registry.valid(offer, call.parameters) ? offer.definition : undefined;
          return { ...call, definition, binding: definition ? offer?.binding : undefined };
        }), Date.now() + 20 * 60_000, result.durable ? undefined : run.workerId, result.durable ? run.leaseId : undefined);
      } else {
        this.store.finish(run.id, "succeeded", result.output, null);
        this.offered.delete(run.id);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof WorkerUnavailable) {
        this.retryAfter = Date.now() + 1_000;
        if (!pause) {
          this.store.requeueUnstarted(run);
          this.offered.delete(run.id);
        }
        return;
      }
      const interrupted = error instanceof ContinuationUnavailable || error instanceof UnknownToolOutcome || error instanceof WorkerInterrupted;
      const durableOutput = this.agentState && (!pause || pause.nativeExecutionId)
        ? this.store.completedAgentReply(run) : undefined;
      if (durableOutput) {
        this.store.finish(run.id, "succeeded", durableOutput, null);
        return;
      }
      const code = error instanceof UnknownToolOutcome ? "tool_outcome_unknown" : error instanceof ContinuationUnavailable
        ? "continuation_unavailable" : error instanceof WorkerInterrupted ? error.code : "execution_failed";
      this.report(error, run.id, code);
      this.store.finish(run.id, interrupted ? "interrupted" : "failed", null, code);
      this.offered.delete(run.id);
      if (error instanceof WorkerInterrupted && this.runtime.cancel) {
        await this.runtime.cancel(run.id, run.workerId).catch((cause: unknown) => {
          if (!(cause instanceof WorkerUnavailable)) this.report(cause, run.id);
        });
      } else await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
    }
  }

  private async execute(run: ClaimedRun, target: ExecutionTarget, signal: AbortSignal): Promise<ExecutionResult> {
    const history = this.store.features.enabled("context-history") ? this.store.historyBefore(run) : [];
    const { modelHistory, snapshot } = await this.contexts.build(history, signal,
      (error) => this.report(error, run.id, "context_compressor_fallback"));
    signal.throwIfAborted();
    if (!this.store.saveRunContext(run, snapshot)) throw new Error("Execution authorization or lease was removed");
    const bot = this.store.getBot(run.botId);
    if (!bot) throw new Error("Bot unavailable");
    const offers = this.runtime.resume ? this.currentTools(run).slice(0, 32) : [];
    const tools = offers.map(({ definition }) => definition);
    if (offers.length) this.offered.set(run.id, new Map(offers.map((tool) => [tool.definition.name, tool])));
    const { delegatedInput, ...context } = this.store.executionContext(run.id);
    const input = delegatedInput ?? run.input;
    const candidates = this.memories?.listMemories(bot.id, 100, run.groupId ? "shared" : undefined)
      .filter((memory) => memory.botId === bot.id && (!run.groupId || memory.visibility === "shared")) ?? [];
    const eligibleNotes = new Set(candidates.map(({ text }) => text));
    const notes = new Set(candidates.length ? this.retriever.retrieve(input, candidates).filter((text) => eligibleNotes.has(text)) : []);
    const request: ExecutionRequest = {
      protocol: 1, runId: run.id, bot, input,
      ...(run.triggerSource ? { triggerSource: run.triggerSource } : {}),
      ...modelHistory,
      memories: [...notes].slice(0, 5).map((text) => text.slice(0, 1_000).toWellFormed()),
      ...context, ...(tools.length ? { tools } : {}),
    };
    if (!this.agentState || tools.some(({ name, effect }) => effect === "desktop" || name.startsWith("computer_"))) {
      return this.runtime.execute(request, target);
    }
    const scope = this.store.toolScope(run.id);
    if (!scope) throw new Error("Agent state authorization was removed");
    const connection = this.agentState.open(run, scope.userId);
    try {
      const frozen = this.store.rememberNativeRequest(run, request);
      const result = await this.runtime.execute({ ...frozen, agentHost: connection.grant }, target);
      return this.durableResult(run, result);
    } finally {
      connection.close();
    }
  }

  private durableResult(run: ClaimedRun, result: ExecutionResult): ExecutionResult {
    if ("tools" in result && result.continuation === run.leaseId.replaceAll("-", "") && this.store.hasNativePause(run, run.leaseId)) {
      return { ...result, durable: true };
    }
    const output = this.store.completedAgentReply(run);
    if (!output || !("output" in result) || result.output !== output) throw new Error("PersistentAgent result differs from its committed state");
    return { protocol: 1, runId: run.id, output };
  }

  private currentTools(run: Run): ToolOffer[] {
    const scope = this.store.toolScope(run.id);
    return scope ? this.registry.available(scope, this.store.tools.enabled(run.botId)) : [];
  }

  private async resume(run: ClaimedRun, pause: ToolPause, control: AbortSignal, target: ExecutionTarget): Promise<ExecutionResult | undefined> {
    if (pause.nativeExecutionId) {
      const request = this.store.nativeAgentRequest(run);
      const scope = this.store.toolScope(run.id);
      if (!this.agentState || !request || !scope || !this.store.hasNativePause(run, pause.nativeExecutionId)
        || this.store.tools.hasExecutingCalls(run.id) || !this.runtime.validateContinuation) throw new ContinuationUnavailable();
      const connection = this.agentState.open(run, scope.userId);
      try {
        const nativeTarget = { ...target, nativeResume: { request, agentHost: connection.grant, previousExecutionId: pause.nativeExecutionId } };
        this.offered.set(run.id, new Map(this.currentTools(run).map((tool) => [tool.definition.name, tool])));
        const result = await this.continueTools(run, pause, control, nativeTarget);
        return result && this.durableResult(run, result);
      } finally { connection.close(); }
    }
    if (!this.runtime.resume || !this.offered.has(run.id) || (pause.workerId && pause.workerId !== target.workerId)) {
      throw new ContinuationUnavailable();
    }
    return this.continueTools(run, pause, control, target);
  }

  private async continueTools(run: Run, pause: ToolPause, control: AbortSignal, target: ExecutionTarget): Promise<ExecutionResult | undefined> {
    if (!this.runtime.resume) throw new ContinuationUnavailable();
    for (const call of this.store.tools.calls(pause)) {
      control.throwIfAborted();
      if (call.status === "ready") {
        await this.runtime.validateContinuation?.(run.id, pause.continuation, target.workerId, target.nativeResume ? target : undefined);
        control.throwIfAborted();
        if (await this.executeTool(run, call, control)) {
          await this.discard(run.id, pause.continuation, target.workerId);
          return undefined;
        }
      }
    }
    const replies = this.store.tools.calls(pause).map(({ status, interruptId, content, image }) => ({
      interruptId, ok: status === "complete", content: content ?? "The tool did not complete.",
      ...(image ? { image } : {}),
    }));
    control.throwIfAborted();
    if (!this.store.canExecute(run.id)) throw new ContinuationUnavailable();
    return this.runtime.resume(run.id, pause.continuation, replies, target);
  }

  private async executeTool(run: Run, call: ToolCallRecord, control: AbortSignal): Promise<boolean> {
    const offer = this.currentTools(run).find(({ definition, binding }) => definition.name === call.name
      && definition.version === call.version && (binding ?? null) === call.binding);
    const signal = AbortSignal.any([control, AbortSignal.timeout(25_000)]);
    const context = this.store.toolContext(run.id, call.id, signal);
    if (!this.store.tools.beginCall(call.id)) throw new Error("Tool was already claimed");
    const stillAllowed = context && offer && offer.definition.effect !== "user_input" && this.registry.valid(offer, call.parameters);
    if (!stillAllowed) {
      this.store.finishTool(call.id, "failed", "Tool permission was removed.");
      return false;
    }
    try {
      const result = await withDeadline(this.registry.execute(offer, call.parameters, context), signal);
      signal.throwIfAborted();
      if (!this.store.toolContext(run.id, call.id, signal)) throw new Error("Run permission was removed");
      if (result.delegation && offer.definition.effect === "handoff" && call.name === "delegate") {
        return this.store.completeDelegation(run.id, call.id, result.delegation);
      }
      const artifact = result.artifact && this.saveArtifact(run, call.id, result.artifact);
      const content = artifact ? `${result.content} Artifact ID: ${artifact.id}` : result.content;
      const image = result.image && validComputerFrame(result.image)
        ? { runId: run.id, data: Buffer.from(result.image).toString("base64") } : undefined;
      this.store.finishTool(call.id, "complete", content.slice(0, 8192).toWellFormed(), artifact, image);
    } catch (error) {
      if (offer.definition.effect === "write" || offer.definition.effect === "desktop") {
        this.store.finishTool(call.id, "unknown", "The tool outcome is unknown. Do not retry automatically.");
        throw new UnknownToolOutcome();
      }
      this.report(error, run.id);
      this.store.finishTool(call.id, "failed", "The tool could not complete.");
    }
    return false;
  }

  private saveArtifact(run: Run, id: string, value: NonNullable<ToolResult["artifact"]>): Artifact {
    const name = value.name.trim();
    if (!name || name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name)
      || !["text/plain", "text/markdown", "application/octet-stream"].includes(value.mediaType)) {
      throw new Error("Invalid artifact metadata");
    }
    const bytes = value.bytes ?? Buffer.from(value.text, "utf8");
    if (bytes.byteLength > (value.bytes ? maxDesktopArtifactBytes : 100_000)) throw new Error("Artifact is too large");
    this.artifacts.put(id, bytes);
    return { id, runId: run.id, groupId: run.groupId, name, mediaType: value.mediaType, size: bytes.byteLength,
      createdAt: new Date().toISOString(), published: false };
  }

  private async discard(id: string, continuation?: string, workerId?: string): Promise<void> {
    if (!continuation || !this.runtime.discard) return;
    try {
      await this.runtime.discard(id, continuation, workerId);
    } catch (error) {
      this.report(error, id);
    }
  }
}
