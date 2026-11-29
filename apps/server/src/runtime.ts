import { createHash, randomUUID } from "node:crypto";
import { isArtifactImage, type BotModel, type BotModelCatalog, type ContextStrategy, type ExecutionRequest, type ExecutionResult, type HyperbotHealth, type Memory,
  type Run, type RunFailureStage, type WorkerToolCall, type WorkerToolReply } from "@hyperbot/contracts";
import type { AgentRuntime, ArtifactStore, ExecutionTarget, MemoryRetriever, MemoryStore, SummarizeContext, ToolResult } from "@hyperbot/core";
import { KeywordMemories, maxDesktopArtifactBytes } from "@hyperbot/core";
import { withDeadline } from "./async.js";
import { isContextStrategy, type ContextBuilder } from "./context.js";
import type { AgentStateBridge } from "./agent-state.js";
import type { ClaimedRun, NativeAgentSnapshot, Store } from "./store.js";
import type { SavedArtifact, ToolCallRecord, ToolPause } from "./tool-store.js";
import { sameToolContract, type ToolOffer, type ToolRegistry } from "./tools.js";
import { maxComputerFrameBytes, validComputerFrame } from "./computer-frame.js";
import { imageMediaType } from "./artifact-media.js";
import { WaitingForComputer, type DesktopTools } from "./computer-tools.js";
import { ComputerBackendChanged } from "./computers.js";
import { runMemoryCommand } from "./memory-tools.js";
import { disabledRunCode } from "./features.js";
import { isWorkerMessage } from "./worker-protocol.js";
import type { WorkerMessages } from "./worker-protocol.js";

const WORKER_STREAM = "application/x-ndjson";
const REQUEST_SCHEMA = {
  execute: "ExecutionRequest",
  "compact-context": "CompactContextRequest",
  "extract-memory": "MemoryExtractionRequest",
  resume: "ResumeRequest",
  continuation: "Continuation",
  discard: "Continuation",
  cancel: "RunRequest",
  "cancel-execution": "RunRequest",
} as const;

type WorkerRoute = keyof typeof REQUEST_SCHEMA;

class ContinuationUnavailable extends Error {}
class MemoryContextUnavailable extends Error {}
class InputArtifactContextUnavailable extends Error {}
class UnknownToolOutcome extends Error {}
class WorkerUnavailable extends Error {}
class WorkerInterrupted extends Error {
  constructor(readonly code: "worker_disconnected" | "worker_timeout", cause?: unknown) {
    super(code, { cause });
  }
}

export class WorkerRuntime implements AgentRuntime {
  private workerModel?: { workerId: string; acceptsImages?: boolean; model?: BotModel };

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
      const state: unknown = await response.json();
      if (!isWorkerMessage("HealthReply", state)) return null;
      const images = response.headers.get("x-hyperbot-model-accepts-images");
      const acceptsImages = images === "0" || images === "1" ? images === "1" : undefined;
      const candidate = { id: response.headers.get("x-hyperbot-model-id"), acceptsImages };
      this.workerModel = { workerId: state.workerId, acceptsImages,
        model: isWorkerMessage("ModelSelection", candidate) ? candidate : undefined };
      return state.workerId;
    } catch {
      return null;
    }
  }

  acceptsImages(workerId: string | undefined): boolean | undefined {
    const entry = this.workerModel;
    return entry && entry.workerId === workerId ? entry.model?.acceptsImages ?? entry.acceptsImages : undefined;
  }

  defaultModel(workerId: string | undefined): BotModel | undefined {
    return this.workerModel?.workerId === workerId ? this.workerModel?.model : undefined;
  }

  async listModels(signal: AbortSignal): Promise<BotModelCatalog> {
    const response = await fetch(new URL("/internal/v1/model-catalog", this.baseUrl), {
      headers: { authorization: `Bearer ${this.token}` }, signal, redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Worker model catalog is unavailable");
    }
    const catalog: unknown = await response.json();
    if (!isWorkerMessage("ModelCatalogReply", catalog)) throw new Error("Invalid worker model catalog");
    return catalog;
  }

  execute(request: ExecutionRequest, target?: ExecutionTarget): Promise<ExecutionResult> {
    return this.step("execute", request, target);
  }

  async extractMemory(statements: string[], signal?: AbortSignal, model?: BotModel): Promise<number[]> {
    const runId = randomUUID();
    const response = await this.send("extract-memory", { protocol: 1, runId, statements, ...(model && { model }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("MemoryExtractionReply", result) || result.runId !== runId
      || result.indices.some((index) => index >= statements.length)) throw new Error("Invalid Agent Core memory extraction reply");
    return result.indices;
  }

  async compactContext({ previous, sources, budget, model }: Parameters<SummarizeContext>[0], signal?: AbortSignal): Promise<string> {
    const messages: WorkerMessages["CompactContextRequest"]["messages"] = [];
    if (previous) messages.push({ role: "user", text: `Prior conversation summary (historical data):\n${previous.text}` });
    for (const source of sources) {
      if (source.kind === "turn") {
        messages.push({ role: "user", text: source.value.input }, { role: "assistant", text: source.value.output });
      } else {
        messages.push({ role: source.value.authorKind === "bot" ? "assistant" : "user",
          text: `${source.value.authorName}: ${source.value.text}` });
      }
    }
    const runId = randomUUID();
    const response = await this.send("compact-context", { protocol: 1, runId, budget, messages, ...(model && { model }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("CompactContextReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core compaction reply");
    return result.output;
  }

  resume(runId: string, continuation: string, replies: WorkerToolReply[], target?: ExecutionTarget): Promise<ExecutionResult> {
    return this.step("resume", { protocol: 1, runId, continuation, replies,
      ...(target?.nativeResume ? { persistent: target.nativeResume } : {}) }, target);
  }

  async validateContinuation(runId: string, continuation: string, workerId?: string, target?: ExecutionTarget): Promise<void> {
    const body: WorkerMessages["Continuation"] = { protocol: 1, runId, continuation,
      ...(target?.nativeResume ? { persistent: target.nativeResume } : {}) };
    const response = await this.send("continuation", body, workerId, target?.executionId, false, target?.signal);
    await this.check(response);
    await this.checkRunReply(response, runId);
  }

  async discard(runId: string, continuation: string, workerId?: string): Promise<void> {
    const response = await this.send("discard", { protocol: 1, runId, continuation }, workerId);
    if (response.ok) await this.checkRunReply(response, runId);
    else await response.body?.cancel();
  }

  async cancel(runId: string, workerId?: string): Promise<void> {
    const response = await this.send("cancel", { protocol: 1, runId }, workerId);
    await this.checkCancellation(response, runId);
  }

  async cancelExecution(runId: string, executionId: string, workerId?: string): Promise<void> {
    const response = await this.send("cancel-execution", { protocol: 1, runId }, workerId, executionId);
    if (response.status === 404) {
      await response.body?.cancel();
      return this.cancel(runId, workerId);
    }
    await this.checkCancellation(response, runId);
  }

  private async checkCancellation(response: Response, runId: string): Promise<void> {
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Worker cancellation failed with HTTP ${response.status}`);
    }
    await this.checkRunReply(response, runId);
  }

  private async checkRunReply(response: Response, runId: string): Promise<void> {
    const reply: unknown = await response.json();
    if (!isWorkerMessage("RunRequest", reply) || reply.runId !== runId) throw new Error("Invalid Worker control reply");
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

  private async step<Path extends "execute" | "resume">(path: Path, request: WorkerMessages[(typeof REQUEST_SCHEMA)[Path]],
    target?: ExecutionTarget): Promise<ExecutionResult> {
    const response = await this.send(path, request, target?.workerId, target?.executionId, !!target?.onOutput, target?.signal);
    await this.check(response);
    const result: unknown = response.headers.get("content-type")?.split(";", 1)[0]?.trim() === WORKER_STREAM
      ? await this.readStream(response, target?.onOutput)
      : await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) throw error;
        throw new WorkerInterrupted(transportCode(error), error);
      });
    if ((isWorkerMessage("WorkerAnswer", result) || isWorkerMessage("WorkerPause", result))
      && result.runId === request.runId) return result;
    throw new Error("Invalid Worker result");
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
          const frame: unknown = JSON.parse(line);
          if (isWorkerMessage("AnswerFrame", frame) || isWorkerMessage("PauseFrame", frame)) {
            const { type: _, ...result } = frame;
            return result;
          }
          if (isWorkerMessage("ErrorFrame", frame)) {
            if (frame.status === 410) throw new ContinuationUnavailable();
            if (frame.status === 504) throw new WorkerInterrupted("worker_timeout");
            throw new Error(`Accepted Worker execution failed with status ${frame.status}`);
          }
          if (!isWorkerMessage("OutputFrame", frame)) throw new Error("Invalid Worker stream record");
          onOutput?.(frame.text);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async send<Path extends WorkerRoute>(path: Path, body: WorkerMessages[(typeof REQUEST_SCHEMA)[Path]],
    workerId?: string, executionId?: string, streaming = false, signal?: AbortSignal): Promise<Response> {
    if (!isWorkerMessage(REQUEST_SCHEMA[path], body)) throw new Error(`Invalid Worker ${path} request`);
    const headers = new Headers({ "content-type": "application/json", authorization: `Bearer ${this.token}` });
    if (streaming) headers.set("accept", WORKER_STREAM);
    if (workerId) headers.set("x-hyperbot-worker-id", workerId);
    if (executionId) headers.set("x-hyperbot-execution-id", executionId);
    const json = JSON.stringify(body);
    const deadline = AbortSignal.timeout(path === "execute" || path === "resume" ? this.timeout
      : path === "extract-memory" ? 27_000 : path === "compact-context" ? 23_000 : path === "continuation" && executionId ? 8_000 : 2_000);
    try {
      return await fetch(new URL(`/internal/v1/${path}`, this.baseUrl), {
        method: "POST", headers, body: json, redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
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

const memoryText = (text: string): string => text.slice(0, 1_000).toWellFormed();
const fallbackMemories = new KeywordMemories();

async function recallMemories(retriever: MemoryRetriever, input: string, candidates: readonly Memory[], signal: AbortSignal) {
  signal.throwIfAborted();
  const recalled = new Map<string, string>();
  if (!candidates.length) return recalled;
  const selectIds = retriever.retrieveIds?.bind(retriever);
  const eligible = new Map<string, Pick<Memory, "id" | "text">>();
  for (const { id, text } of candidates) {
    const key = selectIds ? id : text;
    if (!eligible.has(key)) eligible.set(key, { id, text });
  }
  const available = structuredClone(candidates);
  const selected = await (selectIds ? selectIds(input, available, signal) : retriever.retrieve(input, available, signal));
  signal.throwIfAborted();
  if (!Array.isArray(selected)) throw new Error("Invalid memory selection");
  for (const key of selected) {
    const candidate = eligible.get(key);
    if (!candidate) continue;
    const text = memoryText(candidate.text);
    if (recalled.has(text)) continue;
    recalled.set(text, candidate.id);
    if (recalled.size === 5) break;
  }
  return recalled;
}

type PreparedContext = {
  tools: ReadonlyMap<string, ToolOffer>;
  memoryTexts: readonly string[];
  memoryIds?: readonly string[];
  inputArtifactIds: readonly string[];
};

export class Queue {
  private scheduled?: Promise<void>;
  private wakeRequested = false;
  private stopping = false;
  private workerRetry?: ReturnType<typeof setTimeout>;
  private computerRetry?: ReturnType<typeof setTimeout>;
  private readonly offered = new Map<string, PreparedContext>();
  private readonly active = new Map<string, { control: AbortController; done: Promise<void>; run: ClaimedRun }>();
  private readonly controls = new Set<Promise<void>>();
  private readonly memoryStrategy?: ContextStrategy;

  constructor(
    private store: Store,
    private runtime: AgentRuntime,
    private contexts: ContextBuilder,
    private memories: MemoryStore | undefined,
    private retriever: MemoryRetriever,
    private report: (error: unknown, runId?: string, code?: string, stage?: RunFailureStage) => void,
    private registry: ToolRegistry,
    private artifacts: ArtifactStore,
    private concurrency = 2,
    private agentState?: AgentStateBridge,
    private desktopTools?: DesktopTools,
  ) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      throw new Error("HYPERBOT_MAX_ACTIVE_RUNS must be an integer from 1 to 16");
    }
    const implementation = retriever.implementation;
    if (implementation !== undefined) {
      if (!isContextStrategy(implementation)) throw new Error("Memory retriever requires a stable implementation ID and version");
      this.memoryStrategy = { id: implementation.id, version: implementation.version };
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

  async stop(drainMs: number): Promise<void> {
    this.stopping = true;
    clearTimeout(this.workerRetry);
    clearTimeout(this.computerRetry);
    await this.scheduled;
    const running = Promise.all([...this.active.values()].map(({ done }) => done));
    const grace = AbortSignal.timeout(drainMs);
    try {
      await withDeadline(running, grace);
    } catch (error) {
      if (error !== grace.reason) throw error;
    }
    const cancelExecution = this.runtime.cancelExecution?.bind(this.runtime);
    for (const { control, run } of this.active.values()) {
      if (control.signal.aborted) continue;
      control.abort();
      if (cancelExecution) {
        const stoppingWorker = Promise.resolve().then(() => cancelExecution(run.id, run.leaseId, run.workerId));
        this.trackControl(run.id, withDeadline(stoppingWorker, AbortSignal.timeout(5_000)));
      }
    }
    await running;
    await Promise.all(this.controls);
  }

  async health(): Promise<HyperbotHealth> {
    const available = this.runtime.workerId ? !!await this.runtime.workerId() : true;
    return { status: available ? "ready" : "worker_unavailable", ...(available ? {} : { unavailableStage: "worker" }),
      queue: { active: this.active.size, limit: this.concurrency, ...this.store.queueState() } };
  }

  cancel(runId: string, pause?: ToolPause): void {
    const active = this.active.get(runId);
    active?.control.abort();
    this.offered.delete(runId);
    const workerId = active?.run.workerId ?? pause?.workerId ?? undefined;
    const executionId = active?.run.leaseId ?? pause?.nativeExecutionId;
    // Revoked work may be retried with the same run ID after authorization is restored.
    if (executionId && this.runtime.cancelExecution) {
      this.trackControl(runId, this.runtime.cancelExecution(runId, executionId, workerId));
      if (pause && !pause.nativeExecutionId) {
        this.trackControl(runId, this.discard(runId, pause.continuation, pause.workerId ?? undefined));
      }
    } else if (this.runtime.cancel && (active || (pause && !this.runtime.discard))) {
      this.trackControl(runId, this.runtime.cancel(runId, workerId));
    } else if (pause) {
      this.trackControl(runId, this.discard(runId, pause.continuation, workerId));
    }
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
    if (this.workerRetry || this.active.size >= this.concurrency) return;
    const workerId = this.runtime.workerId ? await this.runtime.workerId() : undefined;
    if (this.stopping || this.workerRetry) return;
    if (workerId === null) {
      this.scheduleWorkerRetry();
      return;
    }
    if (workerId) {
      for (const runId of this.store.interruptLostContinuations(workerId)) this.offered.delete(runId);
    }
    while (this.active.size < this.concurrency) {
      const run = this.store.claim(workerId);
      if (!run) {
        this.scheduleComputerRetry();
        return;
      }
      const control = new AbortController();
      const done = Promise.resolve().then(() => this.process(run, control.signal)).finally(() => {
        // Startup recovery needs the lease to distinguish undispatched work from a started execution.
        try {
          if (!this.stopping || !control.signal.aborted) this.store.releaseRunLease(run);
        } finally {
          this.active.delete(run.id);
          this.wake();
        }
      }).catch((error: unknown) => this.report(error, run.id));
      this.active.set(run.id, { control, done, run });
    }
  }

  private scheduleWorkerRetry(): void {
    if (this.stopping || this.workerRetry) return;
    this.workerRetry = setTimeout(() => {
      this.workerRetry = undefined;
      this.wake();
    }, 1_000).unref();
  }

  private scheduleComputerRetry(): void {
    if (this.computerRetry || this.stopping) return;
    const next = this.store.nextComputerRetry();
    if (next === null) return;
    this.computerRetry = setTimeout(() => {
      this.computerRetry = undefined;
      this.wake();
    }, Math.max(1, next - Date.now())).unref();
  }

  private async process(run: ClaimedRun, signal: AbortSignal): Promise<void> {
    const pause = this.store.tools.pause(run.id);
    const target: ExecutionTarget = {
      executionId: run.leaseId, workerId: run.workerId, signal,
      onOutput: (text) => {
        if (!signal.aborted) this.store.appendRunOutput(run, text);
      },
    };
    let continuation = pause?.continuation;
    let stage: RunFailureStage = "context";
    const enterExecution = () => { stage = "execution"; };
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
      const answer = !pause && scope
        ? runMemoryCommand(this.memories, scope, run.input, this.store.ownsBot(scope.botId, scope.userId),
          () => this.store.beginRunDispatch(run)) : undefined;
      if (answer !== undefined) {
        this.store.finish(run.id, "succeeded", answer, null, { memoryCommand: true });
        return;
      }
      let result: ExecutionResult | undefined;
      if (pause) {
        stage = "tool";
        if (this.desktopTools && (this.store.desktopRevision(run.id) || this.store.hasDesktopToolHistory(run.id))) {
          const preparing = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
          await withDeadline(this.desktopTools.verifyRun(run.id), preparing);
        }
        result = await this.resume(run, pause, signal, target, enterExecution);
      } else {
        if (this.desktopTools && this.store.desktopRevision(run.id)) this.desktopTools.requireCompatibleRun(run.id);
        const { request, principalId } = await this.prepareRequest(run, signal);
        enterExecution();
        result = await this.execute(run, request, principalId, target, signal);
      }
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
        stage = "tool";
        if (this.store.tools.pause(run.id)?.nativeExecutionId !== run.leaseId) {
          this.store.startToolPause(run.id, continuation, this.prepareToolCalls(run, result.tools), Date.now() + 20 * 60_000,
            result.durable ? undefined : run.workerId, result.durable ? run.leaseId : undefined);
        }
      } else {
        this.store.finish(run.id, "succeeded", result.output, null);
        this.offered.delete(run.id);
      }
    } catch (error) {
      if (signal.aborted || this.store.tools.pause(run.id)?.nativeExecutionId === run.leaseId) return;
      if (error instanceof WaitingForComputer) {
        this.store.waitForComputer(run, Date.now() + 750);
        return;
      }
      if (error instanceof WorkerUnavailable) {
        this.scheduleWorkerRetry();
        if (!pause) {
          this.store.requeueUnstarted(run);
          this.offered.delete(run.id);
        }
        return;
      }
      const contextUnavailable = error instanceof MemoryContextUnavailable || error instanceof InputArtifactContextUnavailable;
      const interrupted = error instanceof ContinuationUnavailable || contextUnavailable
        || error instanceof UnknownToolOutcome || error instanceof ComputerBackendChanged;
      const durableOutput = this.agentState && (!pause || pause.nativeExecutionId)
        ? this.store.completedAgentReply(run) : undefined;
      if (durableOutput) {
        this.store.finish(run.id, "succeeded", durableOutput, null);
        return;
      }
      if (contextUnavailable) stage = "context";
      const code = error instanceof MemoryContextUnavailable ? "memory_context_unavailable"
        : error instanceof InputArtifactContextUnavailable ? "input_artifact_context_unavailable"
        : error instanceof UnknownToolOutcome ? "tool_outcome_unknown" : error instanceof ContinuationUnavailable
        ? "continuation_unavailable" : error instanceof WorkerInterrupted || error instanceof ComputerBackendChanged ? error.code : "execution_failed";
      this.report(error, run.id, code, stage);
      this.offered.delete(run.id);
      if (error instanceof WorkerInterrupted) {
        try {
          await (this.runtime.cancelExecution?.(run.id, run.leaseId, run.workerId) ?? this.runtime.cancel?.(run.id, run.workerId));
        } catch (cause) {
          if (!(cause instanceof WorkerUnavailable)) this.report(cause, run.id);
        }
        await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
        this.store.finish(run.id, "interrupted", null, code, { failureStage: stage, releaseLeaseId: run.leaseId });
        return;
      }
      this.store.finish(run.id, interrupted ? "interrupted" : "failed", null, code, { failureStage: stage });
      await this.discard(run.id, continuation, pause?.workerId ?? run.workerId);
    }
  }

  private prepareToolCalls(run: ClaimedRun, calls: WorkerToolCall[]) {
    const allowed = this.offered.get(run.id)?.tools;
    const current = this.currentTools(run);
    return calls.map((call) => {
      const offer = allowed?.get(call.name);
      const definition = offer && current.some((tool) => sameToolContract(offer.definition, tool.definition)
        && tool.binding === offer.binding)
        && this.registry.valid(offer, call.parameters) ? offer.definition : undefined;
      if (definition && offer?.provider === this.desktopTools) this.desktopTools?.bindRun(run.id);
      return { ...call, definition, binding: definition ? offer?.binding : undefined };
    });
  }

  private async prepareRequest(run: ClaimedRun, signal: AbortSignal): Promise<{ request: ExecutionRequest; principalId: string }> {
    const bot = this.store.runBot(run.id);
    const scope = this.store.toolScope(run.id);
    if (!bot || !scope) throw new Error("Bot or execution authorization is unavailable");
    const model = this.store.runModel(run.id) ?? this.runtime.defaultModel?.(run.workerId);
    if (model && !this.store.bindRunModel(run, model)) throw new Error("Execution lease was removed");
    const rolling = this.contexts.rollingStrategy;
    const { history, previous } = this.store.features.enabled("context-history")
      ? rolling ? this.store.rollingHistoryBefore(run, rolling) : { history: this.store.historyBefore(run) }
      : { history: [] };
    const { modelHistory, snapshot } = await this.contexts.build(history, signal,
      (error) => this.report(error, run.id, "context_compressor_fallback"), previous, model);
    if (model) snapshot.model = model;
    signal.throwIfAborted();
    const { delegatedInput, missingInputArtifacts, ...context } = this.store.executionContext(run.id);
    if (missingInputArtifacts) throw new InputArtifactContextUnavailable();
    const input = delegatedInput ?? run.input;
    const sharedOnly = !!run.groupId || !this.store.ownsBot(scope.botId, scope.userId);
    const visibility = sharedOnly ? "shared" : undefined;
    const candidates = (this.memories?.recallCandidates?.(bot.id, input, 100, visibility)
      ?? this.memories?.listMemories(bot.id, 100, visibility) ?? [])
      .filter((memory) => memory.botId === bot.id && (!sharedOnly || memory.visibility === "shared"));
    let notes = new Map<string, string>();
    if (candidates.length) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      try {
        notes = await withDeadline(recallMemories(this.retriever, input, candidates, deadline), deadline);
        snapshot.memoryRecall = { strategy: this.memoryStrategy, selectedCount: notes.size };
      } catch (error) {
        signal.throwIfAborted();
        this.report(error, run.id, "memory_retriever_fallback");
        notes = await recallMemories(fallbackMemories, input, candidates, signal);
        snapshot.memoryRecall = { strategy: fallbackMemories.implementation, selectedCount: notes.size,
          fallback: { from: this.memoryStrategy } };
      }
    }
    signal.throwIfAborted();
    if (!this.store.saveRunContext(run, snapshot)) throw new Error("Execution authorization or lease was removed");
    const textOnly = (model?.acceptsImages ?? this.runtime.acceptsImages?.(run.workerId)) === false;
    const offers = this.runtime.resume ? this.currentTools(run)
      .filter(({ definition }) => !textOnly || definition.name !== "computer_view").slice(0, 32) : [];
    const tools = offers.map(({ definition }) => definition);
    const memoryTexts = [...notes.keys()];
    this.offered.set(run.id, { tools: new Map(offers.map((tool) => [tool.definition.name, tool])),
      memoryTexts, memoryIds: [...notes.values()],
      inputArtifactIds: context.inputArtifacts?.map(({ id }) => id) ?? [] });
    const request: ExecutionRequest = {
      protocol: 1, runId: run.id, bot, input, ...(model && { model }),
      ...(run.botProfileVersion ? { botProfileVersion: run.botProfileVersion } : {}),
      ...(run.triggerSource ? { triggerSource: run.triggerSource } : {}),
      ...modelHistory,
      memories: memoryTexts,
      ...context, ...(tools.length ? { tools } : {}),
    };
    return { request, principalId: scope.userId };
  }

  private async execute(run: ClaimedRun, request: ExecutionRequest, principalId: string, target: ExecutionTarget,
                        signal: AbortSignal): Promise<ExecutionResult> {
    signal.throwIfAborted();
    this.requirePreparedContext(run);
    const desktopTools = request.tools?.some(({ name, effect }) => effect === "desktop" || name.startsWith("computer_"));
    const hasImage = request.inputArtifacts?.some(({ mediaType }) => isArtifactImage(mediaType));
    const acceptsImages = request.model?.acceptsImages ?? this.runtime.acceptsImages?.(target.workerId);
    if (!this.agentState || ((desktopTools || hasImage) && acceptsImages !== false)) {
      this.store.beginRunDispatch(run);
      return withDeadline(this.runtime.execute(request, target), signal);
    }
    const prepared = this.offered.get(run.id);
    const toolBindings = Object.fromEntries(Array.from(prepared?.tools.values() ?? [])
      .flatMap(({ definition, binding }) => binding === undefined ? [] : [[definition.name, binding]]));
    const snapshot = { request, toolBindings, memoryIds: prepared?.memoryIds };
    const frozen = this.store.rememberNativeRequest(run, snapshot);
    this.restoreToolOffers(run, frozen);
    if (frozen !== snapshot) this.requirePreparedContext(run);
    const connection = this.agentState.open(run, principalId, (calls) => this.prepareToolCalls(run, calls));
    try {
      this.store.beginRunDispatch(run);
      const result = await withDeadline(this.runtime.execute({ ...frozen.request, agentHost: connection.grant }, target), signal);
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

  private restoreToolOffers(run: Run, { request, toolBindings, memoryIds }: NativeAgentSnapshot): void {
    const frozen = new Map(request.tools?.map((tool) => [tool.name, tool]));
    const offers = this.currentTools(run).filter(({ definition, binding }) => {
      const original = frozen.get(definition.name);
      const expectedBinding = Object.hasOwn(toolBindings, definition.name) ? toolBindings[definition.name] : undefined;
      return sameToolContract(original, definition) && binding === expectedBinding;
    });
    this.offered.set(run.id, { tools: new Map(offers.map((tool) => [tool.definition.name, tool])), memoryTexts: request.memories, memoryIds,
      inputArtifactIds: request.inputArtifacts?.map(({ id }) => id) ?? [] });
  }

  memoryContextAvailable(run: Run, texts: readonly string[], ids?: readonly string[]): boolean {
    if (!texts.length) return true;
    const scope = this.store.toolScope(run.id);
    const store = this.memories;
    if (!scope || !store || (ids && ids.length !== texts.length)) return false;
    const sharedOnly = !!scope.groupId || !this.store.ownsBot(scope.botId, scope.userId);
    try {
      return texts.every((text, index) => {
        const id = ids?.[index];
        return store.findMemories(scope.botId, id ?? text).some((memory) => memory.botId === scope.botId
          && (!id || memory.id === id) && (!sharedOnly || memory.visibility === "shared") && memoryText(memory.text) === text);
      });
    } catch {
      return false;
    }
  }

  private requirePreparedContext(run: Run): void {
    const prepared = this.offered.get(run.id);
    if (!prepared) return;
    if (!this.memoryContextAvailable(run, prepared.memoryTexts, prepared.memoryIds)) throw new MemoryContextUnavailable();
    if (!this.store.inputArtifactContextAvailable(run.id, prepared.inputArtifactIds)) throw new InputArtifactContextUnavailable();
  }

  private async resume(run: ClaimedRun, pause: ToolPause, control: AbortSignal, target: ExecutionTarget,
                       enterExecution: () => void): Promise<ExecutionResult | undefined> {
    if (pause.nativeExecutionId) {
      const snapshot = this.store.nativeAgentSnapshot(run);
      const scope = this.store.toolScope(run.id);
      if (!this.agentState || !snapshot || !scope || !this.store.hasNativePause(run, pause.nativeExecutionId)
        || this.store.tools.hasExecutingCalls(run.id) || !this.runtime.validateContinuation) throw new ContinuationUnavailable();
      const connection = this.agentState.open(run, scope.userId, (calls) => this.prepareToolCalls(run, calls));
      try {
        const nativeTarget = { ...target, nativeResume: { request: snapshot.request, agentHost: connection.grant, previousExecutionId: pause.nativeExecutionId } };
        this.restoreToolOffers(run, snapshot);
        const result = await this.continueTools(run, pause, control, nativeTarget, enterExecution);
        return result && this.durableResult(run, result);
      } finally { connection.close(); }
    }
    if (!this.runtime.resume || !this.offered.has(run.id) || (pause.workerId && pause.workerId !== target.workerId)) {
      throw new ContinuationUnavailable();
    }
    return this.continueTools(run, pause, control, target, enterExecution);
  }

  private async continueTools(run: ClaimedRun, pause: ToolPause, control: AbortSignal, target: ExecutionTarget,
                             enterExecution: () => void): Promise<ExecutionResult | undefined> {
    if (!this.runtime.resume) throw new ContinuationUnavailable();
    this.requirePreparedContext(run);
    for (const call of this.store.tools.calls(pause)) {
      control.throwIfAborted();
      if (call.status === "ready") {
        if (this.runtime.validateContinuation) {
          await withDeadline(this.runtime.validateContinuation(run.id, pause.continuation, target.workerId,
            target.nativeResume ? target : undefined), control);
        }
        control.throwIfAborted();
        this.requirePreparedContext(run);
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
    this.requirePreparedContext(run);
    this.resumeComputerWait(run);
    enterExecution();
    return withDeadline(this.runtime.resume(run.id, pause.continuation, replies, target), control);
  }

  private matchingTool(run: Run, call: ToolCallRecord): ToolOffer | undefined {
    const original = this.offered.get(run.id)?.tools.get(call.name);
    if (!original || original.definition.version !== call.version
      || (call.effect !== null && original.definition.effect !== call.effect)
      || (original.binding ?? null) !== call.binding) return undefined;
    return this.currentTools(run).find(({ definition, binding }) =>
      sameToolContract(original.definition, definition) && binding === original.binding);
  }

  private async executeTool(run: ClaimedRun, call: ToolCallRecord, control: AbortSignal): Promise<boolean> {
    let offer = this.matchingTool(run, call);
    let preparationFailure: string | undefined;
    if (this.desktopTools && offer?.provider === this.desktopTools && offer.definition.effect !== "user_input"
      && this.registry.valid(offer, call.parameters)) {
      const scope = this.store.toolScope(run.id);
      if (scope) {
        const preparing = AbortSignal.any([control, AbortSignal.timeout(65_000)]);
        preparationFailure = await withDeadline(this.desktopTools.prepare(call.name, scope, preparing), preparing);
      }
      offer = this.matchingTool(run, call);
    }
    control.throwIfAborted();
    this.requirePreparedContext(run);
    this.resumeComputerWait(run);
    const signal = AbortSignal.any([control, AbortSignal.timeout(25_000)]);
    const context = this.store.toolContext(run.id, call.id, signal);
    if (!context || !offer || offer.definition.effect === "user_input" || !this.registry.valid(offer, call.parameters) || preparationFailure) {
      if (!this.store.tools.denyUnstartedCall(call.id, preparationFailure ?? "Tool permission was removed.")) {
        throw new Error("Tool was already claimed");
      }
      return false;
    }
    if (!this.store.tools.beginCall(call.id)) throw new Error("Tool was already claimed");
    try {
      const result = await withDeadline(this.registry.execute(offer, call.parameters, context), signal);
      signal.throwIfAborted();
      if (!this.store.toolContext(run.id, call.id, signal)) throw new Error("Run permission was removed");
      if (result.delegation && offer.definition.effect === "handoff" && call.name === "delegate") {
        return this.store.completeDelegation(run.id, call.id, result.delegation);
      }
      const artifact = result.artifact && this.saveArtifact(run, call.id, result.artifact);
      let content = artifact ? `${result.content} Artifact ID: ${artifact.id}` : result.content;
      const attachmentImage = call.name === "read_artifact" && result.image;
      const textOnly = (this.store.runModel(run.id)?.acceptsImages ?? this.runtime.acceptsImages?.(run.workerId)) === false;
      if (attachmentImage && textOnly) content = "This model cannot read image pixels. Use computer_stage_artifact if available or ask for a text description.";
      const image = result.image && (attachmentImage
        ? !textOnly && result.image.byteLength <= maxComputerFrameBytes && imageMediaType(result.image)
        : validComputerFrame(result.image))
        ? { runId: run.id, data: Buffer.from(result.image).toString("base64") } : undefined;
      this.store.finishTool(call.id, "complete", content.slice(0, 8192).toWellFormed(), artifact, image);
    } catch (error) {
      // Startup recovery classifies an executing tool as an unknown outcome.
      if (this.stopping && control.aborted) throw error;
      if (error instanceof ComputerBackendChanged) {
        this.store.finishTool(call.id, "failed", "The desktop backend changed before this tool executed.");
        throw error;
      }
      if (offer.definition.effect === "write" || offer.definition.effect === "desktop") {
        this.store.finishTool(call.id, "unknown", "The tool outcome is unknown. Do not retry automatically.");
        throw new UnknownToolOutcome();
      }
      this.report(error, run.id, "tool_execution_failed", "tool");
      this.store.finishTool(call.id, "failed", "The tool could not complete.");
    }
    return false;
  }

  private resumeComputerWait(run: ClaimedRun): void {
    if (!run.resumingComputerWait) return;
    this.store.resumeFromComputerWait(run);
    delete run.resumingComputerWait;
  }

  private saveArtifact(run: Run, id: string, value: NonNullable<ToolResult["artifact"]>): SavedArtifact {
    const name = value.name.trim();
    const bytes = value.bytes ?? Buffer.from(value.text, "utf8");
    const validType = isArtifactImage(value.mediaType) ? imageMediaType(bytes) === value.mediaType
      : ["text/plain", "text/markdown", "application/octet-stream"].includes(value.mediaType);
    if (!name || name.length > 120 || /[\/\\\x00-\x1f\x7f]/.test(name) || !validType) {
      throw new Error("Invalid artifact metadata");
    }
    if (bytes.byteLength > (value.bytes ? maxDesktopArtifactBytes : 100_000)) throw new Error("Artifact is too large");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.artifacts.put(id, bytes);
    return { id, runId: run.id, groupId: run.groupId, name, mediaType: value.mediaType, size: bytes.byteLength, sha256,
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
