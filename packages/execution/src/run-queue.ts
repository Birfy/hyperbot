import { createHash } from "node:crypto";
import { isArtifactImage, maxUploadBytes, type AgentHostGrant, type ContextStrategy, type ExecutionRequest, type ExecutionResult,
  type HostToolCatalogReference, type HyperbotHealth,
  type Run, type RunFailureStage, type RunHooks, type WorkerToolCall } from "@hyperbot/contracts";
import type { AgentRuntime, ArtifactStore, BoundToolCatalogEntry, ExecutionTarget, MemoryRetriever, MemoryStore, ResolveRunHooks,
  SteeringPolicy, ToolResult, ToolScope } from "@hyperbot/core";
import { ContinuationUnavailable, KeywordMemories, maxDownloadedArtifactBytes, ToolNotDispatched, ToolReadFailed,
  WorkerInterrupted, WorkerUnavailable } from "@hyperbot/core";
import { withDeadline } from "@hyperbot/runtime";
import { isContextStrategy, isStandaloneGreeting, type ContextBuilder } from "./context.js";
import { steeringRevision, type AgentStatePort } from "./agent-state.js";
import type { ClaimedRun, NativeAgentSnapshot, RuntimeStore } from "@hyperbot/persistence";
import type { SavedArtifact, ToolCallRecord, ToolPause } from "@hyperbot/persistence/tool-store";
import { hostedAttachmentToolName } from "./task-materials.js";
import { invocationDefinition, sameToolContract, type ToolOffer, type ToolRegistry } from "./tools.js";
import { validComputerFrame } from "@hyperbot/computer-protocol";
import { imageMediaType } from "@hyperbot/persistence/artifact-media";
import { WaitingForComputer, type DesktopToolProvider } from "./computer-tools.js";
import { ComputerBackendChanged, type ComputerService } from "./computers.js";
import { memoryText, recallMemories, semanticHits } from "@hyperbot/memory";
import { memoryVisibility } from "./memory-search.js";
import { runMemoryCommand } from "./memory-tools.js";
import { disabledRunCode } from "@hyperbot/persistence/features";

import { maxStoredToolResult, toolReply } from "./tool-results.js";
import { parseHostWait } from "./host-execution.js";

class MemoryContextUnavailable extends Error {}
class InputArtifactContextUnavailable extends Error {}
class UnknownToolOutcome extends Error {}
class RunHooksChanged extends Error {}
class SteeringUnavailable extends Error {}

const fallbackMemories = new KeywordMemories();

type PreparedCatalog = { reference: HostToolCatalogReference; entries: ReadonlyMap<string, BoundToolCatalogEntry> };

type PreparedContext = {
  tools: ReadonlyMap<string, ToolOffer>;
  catalog?: PreparedCatalog;
  memoryTexts: readonly string[];
  memoryIds?: readonly string[];
  inputArtifactIds: readonly string[];
  hooks?: RunHooks;
  steeringRevision?: string;
};

export class Queue {
  private scheduled?: Promise<void>;
  private wakeRequested = false;
  private stopping = false;
  private wakeTimer?: ReturnType<typeof setInterval>;
  private draining?: Promise<void>;
  private workerRetry?: ReturnType<typeof setTimeout>;
  private computerRetry?: ReturnType<typeof setTimeout>;
  private readonly offered = new Map<string, PreparedContext>();
  private readonly active = new Map<string, { control: AbortController; done: Promise<void>; run: ClaimedRun; workerStop?: Promise<void> }>();
  private readonly controls = new Set<Promise<void>>();
  private readonly memoryStrategy?: ContextStrategy;

  constructor(
    private store: RuntimeStore,
    private runtime: AgentRuntime,
    private contexts: ContextBuilder,
    private memories: MemoryStore | undefined,
    private retriever: MemoryRetriever,
    private report: (error: unknown, runId?: string, code?: string, stage?: RunFailureStage) => void,
    private registry: ToolRegistry,
    private artifacts: ArtifactStore,
    private concurrency = 2,
    private agentState?: AgentStatePort,
    private desktopTools?: DesktopToolProvider,
    private resolveRunHooks?: ResolveRunHooks,
    private steeringPolicy?: SteeringPolicy,
    private replyPacing?: ExecutionRequest["replyPacing"],
    private nativeWindowTokens?: number,
    private nativeFinalization?: "final_answer",
    private nativeToolIterations?: number,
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

  start(computers?: Pick<ComputerService, "available" | "compatible">, desktopBinding: string | null = null): void {
    if (this.stopping || this.wakeTimer) return;
    const cancelExecution = this.runtime.cancelExecution?.bind(this.runtime);
    this.store.interruptStaleRuns(!!this.agentState, (run, pause, { request, memoryIds, toolBindings }) => {
      if (request.steeringRevision && !this.steeringPolicyMatches(run, request.steeringRevision)) return "steering_unavailable";
      if (!this.runHooksAvailable(run, request.runHooks)) return "run_hooks_changed";
      if (!this.memoryContextAvailable(run, request.memories, memoryIds)) return "memory_context_unavailable";
      if (!this.store.inputArtifactContextAvailable(run.id, request.inputArtifacts?.map(({ id }) => id) ?? [])) {
        return "input_artifact_context_unavailable";
      }
      const scope = this.store.toolScope(run.id);
      if (!scope) return false;
      if (!scope.hostExecution && !this.store.features.enabled("context-history")
        && (request.history.length || request.groupHistory?.length || request.historySummaries?.length)) return false;
      const desktopRevision = this.store.desktopRevision(run.id);
      if (desktopRevision && computers && !computers.compatible(run.id)) return "computer_backend_changed";
      if (desktopRevision ? !computers : this.store.hasDesktopToolHistory(run.id)) return false;
      const enabled = this.store.tools.enabled(run.botId);
      const offers = this.currentTools(run);
      if (!scope.hostExecution && this.store.tools.loadedSkillBindings(run.id, run.attempt ?? 0)
        .some(binding => !offers.some(o => o.definition.name === "read_skill" && o.binding === binding))) return false;
      const original = new Map(request.tools?.map((tool) => [tool.name, tool]));
      const catalog = this.snapshotCatalog(request.toolCatalog, toolBindings);
      return this.store.tools.calls(pause).every((call) => {
        if (!call.hostWait && call.status !== "pending" && call.status !== "ready") return true;
        const deferred = this.resolveCatalogTool(scope, catalog, call.name);
        const candidates = deferred ? [deferred] : offers.filter(({ definition }) => sameToolContract(original.get(call.name), definition));
        return candidates.some((offer) => offer.definition.name === call.name && offer.definition.version === call.version
          && (call.effect === null || offer.definition.effect === call.effect) && (offer.binding ?? null) === call.binding
          && (!call.hostApproval || (offer.kind === "scoped" && !!offer.provider.prepareHostApproval)))
          || (desktopRevision && computers && !computers.available && this.desktopTools?.available(call.name, scope)
            && enabled.has(call.name) && call.binding === desktopBinding && this.desktopTools.definitions().some((definition) =>
              sameToolContract(original.get(call.name), definition) && definition.version === call.version
              && (call.effect === null || definition.effect === call.effect)));
      });
    }, cancelExecution && ((runId, executionId, workerId) => {
      this.stopWorker(runId, () => cancelExecution(runId, executionId, workerId, { executionOnly: true }));
    }));
    this.wakeTimer = setInterval(() => this.wake(), 5_000).unref();
    this.wake();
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

  stop(drainMs: number): Promise<void> {
    return this.draining ??= this.drain(drainMs);
  }

  private async drain(drainMs: number): Promise<void> {
    this.stopping = true;
    clearInterval(this.wakeTimer);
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
    for (const active of this.active.values()) {
      if (active.control.signal.aborted) continue;
      if (cancelExecution) {
        const { run } = active;
        active.workerStop = this.stopWorker(run.id, () => cancelExecution(run.id, run.leaseId, run.workerId));
      }
      active.control.abort();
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
    this.offered.delete(runId);
    const workerId = active?.run.workerId ?? pause?.workerId ?? undefined;
    const executionId = active?.run.leaseId ?? pause?.nativeExecutionId;
    // Revoked work may be retried with the same run ID after authorization is restored.
    const cancelExecution = this.runtime.cancelExecution?.bind(this.runtime);
    const cancel = this.runtime.cancel?.bind(this.runtime);
    if (executionId && cancelExecution) {
      const stop = active?.workerStop ?? this.stopWorker(runId, () => cancelExecution(runId, executionId, workerId));
      if (active) active.workerStop = stop;
      if (pause && !pause.nativeExecutionId) {
        this.trackControl(runId, this.discard(runId, pause.continuation, pause.workerId ?? undefined));
      }
    } else if (cancel && (active || (pause && !this.runtime.discard))) {
      const stop = active?.workerStop ?? this.stopWorker(runId, () => cancel(runId, workerId));
      if (active) active.workerStop = stop;
    } else if (pause) {
      this.trackControl(runId, this.discard(runId, pause.continuation, workerId));
    }
    active?.control.abort();
    this.wake();
  }

  private stopWorker(runId: string, stop: () => Promise<void>): Promise<void> {
    return this.trackControl(runId, withDeadline(Promise.resolve().then(stop), AbortSignal.timeout(5_000)));
  }

  private trackControl(runId: string, work: Promise<void>): Promise<void> {
    const pending = work.catch((error: unknown) => this.report(error, runId)).finally(() => { this.controls.delete(pending); });
    this.controls.add(pending);
    return pending;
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
          if (run.conversationId && this.active.size) {
            for (const { run: child } of this.active.values()) {
              if (!child.conversationId && this.store.specialist(child.id)?.rootId === run.id
                && this.store.getRun(child.id)?.state === "cancelled") this.cancel(child.id);
            }
          }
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
    // A tool pause keeps the last preview visible until the resumed model starts writing.
    let replacePreview = !!pause;
    const target: ExecutionTarget = {
      executionId: run.leaseId, workerId: run.workerId, signal,
      onReceiptRecovery: (start, end) => this.store.recordWorkerReconnect(run.id, run.leaseId, start, end),
      onOutput: (text, phase) => {
        if (signal.aborted) return;
        this.store.appendRunOutput(run, text, phase ?? (replacePreview ? "replace" : undefined));
        replacePreview = phase === "opening";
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
      const answer = !pause && scope && !this.store.specialist(run.id) && !this.store.isTeamDraft(run.id) && !this.store.hostExecutionRequest?.(run.id)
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
      const contextUnavailable = error instanceof MemoryContextUnavailable || error instanceof InputArtifactContextUnavailable || error instanceof RunHooksChanged;
      const interrupted = error instanceof ContinuationUnavailable || contextUnavailable
        || error instanceof UnknownToolOutcome || error instanceof ComputerBackendChanged || error instanceof SteeringUnavailable;
      const durableOutput = this.agentState && (!pause || pause.nativeExecutionId)
        ? this.store.completedAgentReply(run) : undefined;
      if (durableOutput) {
        this.store.finish(run.id, "succeeded", durableOutput, null);
        return;
      }
      const budgetDenied = this.store.modelBudgetDenied(run);
      if (contextUnavailable) stage = "context";
      if (error instanceof SteeringUnavailable) stage = "configuration";
      const code = budgetDenied ? "model_budget_exceeded" : error instanceof MemoryContextUnavailable ? "memory_context_unavailable"
        : error instanceof InputArtifactContextUnavailable ? "input_artifact_context_unavailable"
        : error instanceof RunHooksChanged ? "run_hooks_changed"
        : error instanceof SteeringUnavailable ? "steering_unavailable"
        : error instanceof UnknownToolOutcome ? "tool_outcome_unknown" : error instanceof ContinuationUnavailable
        ? "continuation_unavailable" : error instanceof WorkerInterrupted || error instanceof ComputerBackendChanged ? error.code
        : this.store.nativeAgentFailure(run) ?? "execution_failed";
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
    const prepared = this.offered.get(run.id);
    const current = this.currentTools(run);
    const scope = this.store.toolScope(run.id);
    return calls.map((call) => {
      const eager = prepared?.tools.get(call.name);
      const offer = prepared?.hooks?.deniedTools.includes(call.name) ? undefined
        : eager ? (current.some((tool) => sameToolContract(eager.definition, tool.definition) && eager.binding === tool.binding) ? eager : undefined)
        : this.resolveCatalogTool(scope, prepared?.catalog, call.name);
      const definition = offer && this.registry.valid(offer, call.parameters) ? invocationDefinition(offer, call.parameters, run.id) : undefined;
      if (definition && offer?.provider === this.desktopTools) this.desktopTools?.bindRun(run.id);
      const hostApproval = definition?.effect === "write" && offer?.kind === "scoped" && !!offer.provider.prepareHostApproval
        && !!this.store.parkHostTool && !!this.store.hostExecutionRequest?.(run.id);
      return { ...call, definition, binding: definition ? offer?.binding : undefined, ...(hostApproval && { hostApproval }) };
    });
  }

  private async prepareRequest(run: ClaimedRun, signal: AbortSignal): Promise<{ request: ExecutionRequest; principalId: string }> {
    const bot = this.store.runBot(run.id);
    const scope = this.store.toolScope(run.id);
    if (!bot || !scope) throw new Error("Bot or execution authorization is unavailable");
    const hosted = this.store.hostExecutionRequest?.(run.id);
    const runSteeringRevision = hosted ? undefined : steeringRevision(this.steeringPolicy, scope);
    const model = this.store.runModel(run.id) ?? this.runtime.defaultModel?.(run.workerId);
    if (model && !this.store.bindRunModel(run, model)) throw new Error("Execution lease was removed");
    const { delegatedInput, missingInputArtifacts, ...context } = this.store.executionContext(run.id);
    if (missingInputArtifacts) throw new InputArtifactContextUnavailable();
    const specialist = !run.conversationId && this.store.specialist(run.id);
    const input = specialist
      ? `You are the private ${specialist.role} specialist. ${specialist.role === "review"
        ? "Check claims against the evidence. Report contradictions and gaps."
        : "Gather evidence, cite the source of each finding and flag uncertainty."} Return findings to the parent Bot.\n${run.input}`
      : delegatedInput ?? run.input;
    const greeting = !hosted && this.replyPacing === "adaptive-v1" && !run.groupId && !run.triggerSource
      && !context.quotedMessage && !context.inputArtifacts?.length && isStandaloneGreeting(input);
    const rolling = greeting ? undefined : this.contexts.rollingStrategy;
    const { history, previous } = hosted ? { history: this.store.historyBefore(run) } : this.store.features.enabled("context-history")
      ? rolling ? this.store.rollingHistoryBefore(run, rolling) : { history: this.store.historyBefore(run) }
      : { history: [] };
    const hostWindow = hosted?.context.windowTokens;
    const usesContextCompressor = !hostWindow && !greeting && (!hosted || this.store.features.enabled("context-history"));
    const budget = usesContextCompressor ? this.agentState?.openBudget({ claim: run }) : undefined;
    if (hosted && !hostWindow && !this.store.features.enabled("context-history") && history.length > 8) {
      throw new Error("host_context_history_unavailable");
    }
    const hostedContext = hosted && hostWindow ? this.contexts.supplied([], hosted.context.revision)
      : hosted && this.store.features.enabled("context-history")
      ? await this.contexts.build(history, signal,
        (error) => this.report(error, run.id, "context_compressor_fallback"), previous, model, budget?.grant)
        .finally(() => budget?.close())
      : hosted ? this.contexts.supplied(history, hosted.context.revision) : undefined;
    const builtContext = hosted && hostedContext ? { ...hostedContext, snapshot: { ...hostedContext.snapshot, sourceRevision: hosted.context.revision } }
      : greeting ? this.contexts.recentForGreeting(history)
      : await this.contexts.build(history, signal,
        (error) => this.report(error, run.id, "context_compressor_fallback"), previous, model, budget?.grant)
        .finally(() => budget?.close());
    const { modelHistory, snapshot } = builtContext;
    if (model) snapshot.model = model;
    signal.throwIfAborted();
    const teamDraft = this.store.isTeamDraft(run.id);
    const visibility = memoryVisibility(this.store, scope);
    const candidates = greeting || specialist ? [] : (this.memories?.recallCandidates?.(bot.id, input, 100, visibility)
      ?? this.memories?.listMemories(bot.id, 100, visibility) ?? [])
      .filter((memory) => memory.botId === bot.id && (!visibility || memory.visibility === visibility));
    let notes = new Map<string, string>();
    if (greeting && this.memories) {
      // Read only the pinned prefix for greetings; never send a greeting through the retrieval worker.
      for (const note of this.memories.listMemories(bot.id, 2, visibility)) {
        if (note.pinned && note.botId === bot.id && (!visibility || note.visibility === visibility)) {
          notes.set(memoryText(note.text), note.id);
        }
      }
    }
    const semantic = !greeting && !specialist && this.memories && scope
      ? await semanticHits(this.retriever, this.memories, scope, input, visibility, signal) : [];
    if (candidates.length || semantic.length) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      try {
        notes = await withDeadline(recallMemories(this.retriever, input, candidates, deadline, semantic), deadline);
        snapshot.memoryRecall = { strategy: this.memoryStrategy, selectedCount: notes.size };
      } catch (error) {
        signal.throwIfAborted();
        this.report(error, run.id, "memory_retriever_fallback");
        notes = await recallMemories(fallbackMemories, input, candidates, signal, semantic);
        snapshot.memoryRecall = { strategy: fallbackMemories.implementation, selectedCount: notes.size,
          fallback: { from: this.memoryStrategy } };
      }
    }
    signal.throwIfAborted();
    if (semantic.length && this.memories) {
      for (const [text, id] of notes) {
        const version = [...candidates, ...semantic].find(m => m.id === id)?.version;
        if (!this.memories.findMemories(bot.id, id).some(m => m.id === id && m.version === version
          && m.botId === bot.id && (!visibility || m.visibility === visibility) && memoryText(m.text) === text)) notes.delete(text);
      }
    }
    if (!this.store.saveRunContext(run, snapshot)) throw new Error("Execution authorization or lease was removed");
    const textOnly = (model?.acceptsImages ?? this.runtime.acceptsImages?.(run.workerId)) === false;
    const offers = this.runtime.resume ? this.currentTools(run)
      .filter(({ definition }) => (!textOnly || definition.name !== "computer_view")
        && (!teamDraft || this.store.teamDraftToolAllowed(run.id, definition.name, definition.effect))) : [];
    const tools = offers.map(({ definition }) => definition);
    const reference = hosted?.toolCatalog;
    if (reference) this.requireCatalogWorker(run);
    const catalogEntries = reference ? this.registry.catalog(scope, reference, tools.map(({ name }) => name)) : [];
    const catalog = reference && { reference, entries: new Map(catalogEntries.map((binding) => [binding.entry.name, binding])) };
    const hooks = this.resolveRunHooks?.(scope, [...tools.map(({ name }) => name), ...catalogEntries.map(({ entry }) => entry.name)]);
    const memoryTexts = [...notes.keys()];
    this.offered.set(run.id, { tools: new Map(offers.map((tool) => [tool.definition.name, tool])),
      catalog, memoryTexts, memoryIds: [...notes.values()],
      inputArtifactIds: context.inputArtifacts?.map(({ id }) => id) ?? [], hooks, steeringRevision: runSteeringRevision });
    const hostBudget = hosted?.budget?.maxModelCalls;
    const hostIterations = hostBudget !== undefined && hostBudget >= 2 ? hostBudget - 1 : undefined;
    const toolIterations = hostIterations === undefined
      ? this.nativeToolIterations
      : this.nativeToolIterations === undefined ? hostIterations : Math.min(this.nativeToolIterations, hostIterations);
    const finalization = this.nativeFinalization ?? (hostBudget !== undefined && hostBudget >= 2 ? "final_answer" : undefined);
    const request: ExecutionRequest = {
      protocol: 1, runId: run.id, bot, input, ...(model && { model }), ...(hooks && { runHooks: hooks }),
      ...(runSteeringRevision && { steeringRevision: runSteeringRevision }),
      ...(!hosted && this.replyPacing && { replyPacing: this.replyPacing }),
      ...(hosted?.context.protectedInstructions && { protectedInstructions: hosted.context.protectedInstructions }),
      ...((hostWindow ?? this.nativeWindowTokens) !== undefined && { nativeWindowTokens: hostWindow ?? this.nativeWindowTokens }),
      ...(hosted && hostWindow && { hostHistory: hosted.context.history.map(({ input, output }) => ({ input, output })) }),
      ...(finalization && { nativeFinalization: finalization }),
      ...(toolIterations !== undefined && { nativeToolIterations: toolIterations }),
      ...(run.botProfileVersion ? { botProfileVersion: run.botProfileVersion } : {}),
      ...(run.triggerSource ? { triggerSource: run.triggerSource } : {}),
      ...modelHistory,
      memories: memoryTexts,
      ...context, ...(tools.length ? { tools } : {}),
      ...(reference && { toolCatalog: { ...reference, entries: catalogEntries.map(({ entry }) => entry) } }),
    };
    return { request, principalId: scope.userId };
  }

  private async execute(run: ClaimedRun, request: ExecutionRequest, principalId: string, target: ExecutionTarget,
                        signal: AbortSignal): Promise<ExecutionResult> {
    signal.throwIfAborted();
    this.requirePreparedContext(run);
    if (!this.agentState) {
      this.store.beginRunDispatch(run);
      return withDeadline(this.runtime.execute(request, target), signal);
    }
    const prepared = this.offered.get(run.id);
    const toolBindings = Object.fromEntries([
      ...Array.from(prepared?.tools.values() ?? []).flatMap(({ definition, binding }) => binding === undefined ? [] : [[definition.name, binding]]),
      ...Array.from(prepared?.catalog?.entries.values() ?? [], ({ entry, binding }) => [entry.name, binding]),
    ]);
    const snapshot = { request, toolBindings, memoryIds: prepared?.memoryIds };
    const frozen = this.store.rememberNativeRequest(run, snapshot);
    this.restoreToolOffers(run, frozen);
    if (frozen !== snapshot) this.requirePreparedContext(run);
    const connection = this.openAgentState(run, principalId, frozen.request);
    try {
      this.store.beginRunDispatch(run);
      const result = await withDeadline(this.runtime.execute({ ...frozen.request, agentHost: this.workerGrant(run, connection.grant) }, target), signal);
      return this.durableResult(run, result);
    } finally {
      await this.active.get(run.id)?.workerStop;
      connection.close();
    }
  }

  private workerGrant(run: ClaimedRun, grant: AgentHostGrant): AgentHostGrant {
    const modelConnection = this.store.hostModelConnection?.(run.id);
    return modelConnection ? { ...grant, modelConnection } : grant;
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
    const offers = scope ? this.registry.available(scope, this.store.tools.enabled(run.botId)) : [];
    const child = !run.conversationId && this.store.specialist(run.id);
    if (child) {
      const parent = this.store.nativeAgentSnapshot(this.store.getRun(child.rootId)!);
      const allowed = new Set(parent?.request.tools?.filter(tool => tool.effect === "read"
        && !parent.request.runHooks?.deniedTools.includes(tool.name)).map(tool => tool.name));
      return offers.filter(({ definition }) => allowed.has(definition.name) && definition.effect === "read"
        && ["web_search", "fetch_webpage", "read_artifact", "read_skill", "search_skills", "read_tool_result", "get_utc_time"].includes(definition.name));
    }
    return !scope?.hostExecution?.toolCatalog && offers.length === 1 && offers[0].definition.name === "read_tool_result" ? [] : offers;
  }

  private snapshotCatalog(catalog: ExecutionRequest["toolCatalog"], bindings: NativeAgentSnapshot["toolBindings"]): PreparedCatalog | undefined {
    if (!catalog) return;
    const { id, version, entries } = catalog;
    return { reference: { id, version }, entries: new Map(entries.flatMap((entry) => Object.hasOwn(bindings, entry.name)
      ? [[entry.name, { entry, binding: bindings[entry.name] }]] : [])) };
  }

  private resolveCatalogTool(scope: ToolScope | undefined, catalog: PreparedCatalog | undefined, name: string) {
    const descriptor = catalog?.entries.get(name);
    if (scope && catalog && descriptor) return this.registry.resolveCatalogTool(scope, catalog.reference, descriptor);
  }

  private requireCatalogWorker(run: ClaimedRun) {
    if (!this.agentState || (run.workerId && this.runtime.workerVersion
      && this.runtime.workerVersion(run.workerId)?.toolCatalog !== 1)) throw new ContinuationUnavailable();
  }

  private openAgentState(run: ClaimedRun, principalId: string, request: ExecutionRequest) {
    return this.agentState!.open(run, principalId, (calls) => this.prepareToolCalls(run, calls), request.steeringRevision,
      request.toolCatalog && ((names) => {
        const scope = this.store.toolScope(run.id);
        const prepared = this.offered.get(run.id);
        if (!scope || !prepared?.catalog) return [];
        return [...new Set(names)].flatMap((name) => {
          if (prepared.hooks?.deniedTools.includes(name)) return [];
          const offer = this.resolveCatalogTool(scope, prepared.catalog, name);
          return offer ? [offer.definition] : [];
        });
      }));
  }

  private restoreToolOffers(run: Run, { request, toolBindings, memoryIds }: NativeAgentSnapshot): void {
    const frozen = new Map(request.tools?.map((tool) => [tool.name, tool]));
    const offers = this.currentTools(run).filter(({ definition, binding }) => {
      const original = frozen.get(definition.name);
      const expectedBinding = Object.hasOwn(toolBindings, definition.name) ? toolBindings[definition.name] : undefined;
      return sameToolContract(original, definition) && binding === expectedBinding;
    });
    this.offered.set(run.id, { tools: new Map(offers.map((tool) => [tool.definition.name, tool])),
      catalog: this.snapshotCatalog(request.toolCatalog, toolBindings), memoryTexts: request.memories, memoryIds,
      inputArtifactIds: request.inputArtifacts?.map(({ id }) => id) ?? [], hooks: request.runHooks, steeringRevision: request.steeringRevision });
  }

  memoryContextAvailable(run: Run, texts: readonly string[], ids?: readonly string[]): boolean {
    if (ids && ids.length !== texts.length) return false;
    try {
      const notes: { text: string; id?: string; version?: number }[] = texts.map((text, index) => ({ id: ids?.[index], text }));
      // A host can supply a tool with the same name as the Bot memory tool.
      if (!this.store.hostExecutionRequest?.(run.id)) {
        notes.push(...this.store.tools.searchedMemoryNotes(run.id, run.attempt ?? 0));
      }
      if (!notes.length) return true;
      const scope = this.store.toolScope(run.id);
      const store = this.memories;
      if (!scope || !store) return false;
      const sharedOnly = memoryVisibility(this.store, scope) === "shared";
      return notes.every(({ text, id, version }) => {
        return store.findMemories(scope.botId, id ?? text).some((memory) => {
          if (memory.botId !== scope.botId || (id && memory.id !== id) || (sharedOnly && memory.visibility !== "shared")) return false;
          if (memoryText(memory.text) === text && (version == null || memory.version === version)) return true;
          // The current run may acknowledge its own approved revision to a memory it was allowed to read.
          const source = memory.updatedFrom;
          return !!id && !sharedOnly && source.kind === "agent" && source.userId === scope.userId
            && source.runId === run.id && !!source.actionId
            && this.store.tools.completedMemoryRevision(run.id, run.attempt ?? 0, source.actionId, id, memory.version);
        });
      });
    } catch {
      return false;
    }
  }

  steeringPolicyMatches(run: Run, revision: string): boolean {
    return steeringRevision(this.steeringPolicy, this.store.toolScope(run.id)) === revision;
  }

  canSteer(run: Run): boolean {
    const revision = this.store.nativeAgentSnapshot(run)?.request.steeringRevision;
    return !!revision && this.steeringPolicyMatches(run, revision);
  }

  canSteerConversation(run: Run): boolean {
    const snapshot = this.store.nativeAgentSnapshot(run);
    if (!snapshot) return !!steeringRevision(this.steeringPolicy, this.store.toolScope(run.id, true));
    const revision = snapshot.request.steeringRevision;
    return !!revision && this.steeringPolicyMatches(run, revision);
  }

  runHooksAvailable(run: Run, hooks?: RunHooks): boolean {
    if (!hooks && !this.resolveRunHooks) return true;
    const scope = this.store.toolScope(run.id);
    if (!scope) return false;
    try {
      const frozen = this.store.nativeAgentSnapshot(run)?.request;
      const offered = this.offered.get(run.id);
      const names = frozen ? [...(frozen.tools ?? []), ...(frozen.toolCatalog?.entries ?? [])].map(({ name }) => name)
        : [...offered?.tools.keys() ?? [], ...offered?.catalog?.entries.keys() ?? []];
      return hooks?.revision === this.resolveRunHooks?.(scope, names)?.revision;
    } catch {
      return false;
    }
  }

  private requirePreparedContext(run: Run): void {
    const prepared = this.offered.get(run.id);
    if (!prepared) return;
    if (this.runtime.resume) {
      const loaded = this.store.tools.loadedSkillBindings(run.id, run.attempt ?? 0);
      if (loaded.length && !this.store.hostExecutionRequest?.(run.id)) {
        const current = this.currentTools(run).find(o => o.definition.name === "read_skill");
        if (loaded.some(binding => binding !== current?.binding)) throw new ContinuationUnavailable();
      }
    }
    if (!this.runHooksAvailable(run, prepared.hooks)) throw new RunHooksChanged();
    if (prepared.steeringRevision && !this.steeringPolicyMatches(run, prepared.steeringRevision)) throw new SteeringUnavailable();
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
      if (snapshot.request.toolCatalog) this.requireCatalogWorker(run);
      const connection = this.openAgentState(run, scope.userId, snapshot.request);
      try {
        const nativeTarget = { ...target, nativeResume: { request: snapshot.request,
          agentHost: this.workerGrant(run, connection.grant), previousExecutionId: pause.nativeExecutionId } };
        this.restoreToolOffers(run, snapshot);
        const result = await this.continueTools(run, pause, control, nativeTarget, enterExecution);
        return result && this.durableResult(run, result);
      } finally {
        await this.active.get(run.id)?.workerStop;
        connection.close();
      }
    }
    if (!this.runtime.resume || !this.offered.has(run.id) || (pause.workerId && pause.workerId !== target.workerId)) {
      throw new ContinuationUnavailable();
    }
    return this.continueTools(run, pause, control, target, enterExecution);
  }

  private isConcurrencySafeHostTool(run: Run, call: ToolCallRecord): boolean {
    if (call.hostApproval) return false;
    return this.store.hostSubmittedTools?.(run.id)?.some((tool) => tool.name === call.name && tool.concurrencySafe === true) ?? false;
  }

  private async continueTools(run: ClaimedRun, pause: ToolPause, control: AbortSignal, target: ExecutionTarget,
                             enterExecution: () => void): Promise<ExecutionResult | undefined> {
    if (!this.runtime.resume) throw new ContinuationUnavailable();
    this.requirePreparedContext(run);
    let waiting = false;
    for (const call of this.store.tools.calls(pause)) {
      control.throwIfAborted();
      if (call.hostWait && !this.matchingTool(run, call)) throw new ContinuationUnavailable();
      if (call.status === "ready") {
        // Do not start a non-concurrency-safe call while concurrency-safe host waits are open.
        if (waiting && !this.isConcurrencySafeHostTool(run, call)) return undefined;
        if (this.runtime.validateContinuation) {
          await withDeadline(this.runtime.validateContinuation(run.id, pause.continuation, target.workerId,
            target.nativeResume ? target : undefined), control);
        }
        control.throwIfAborted();
        this.requirePreparedContext(run);
        const disposition = await this.executeTool(run, call, control);
        if (disposition === "waiting") {
          if (!this.isConcurrencySafeHostTool(run, call)) return undefined;
          waiting = true;
          continue;
        }
        if (disposition === "delegated") {
          await this.discard(run.id, pause.continuation, target.workerId);
          return undefined;
        }
      }
    }
    if (waiting) return undefined;
    const prepared = this.offered.get(run.id);
    const canPage = !!prepared?.tools.has("read_tool_result") && !prepared.hooks?.deniedTools.includes("read_tool_result");
    const toolResultLimits = this.store.hostExecutionRequest?.(run.id)?.toolResultLimits;
    const replies = this.store.tools.calls(pause).map(call => ({
      interruptId: call.interruptId, ok: call.status === "complete", content: toolReply(call, canPage, toolResultLimits),
      ...(call.imageRef ? { imageRef: call.imageRef } : {}),
    }));
    control.throwIfAborted();
    if (!this.store.canExecute(run.id)) throw new ContinuationUnavailable();
    this.requirePreparedContext(run);
    this.resumeComputerWait(run);
    enterExecution();
    return withDeadline(this.runtime.resume(run.id, pause.continuation, replies, target), control);
  }

  private matchingTool(run: Run, call: ToolCallRecord): ToolOffer | undefined {
    const prepared = this.offered.get(run.id);
    if (prepared?.hooks?.deniedTools.includes(call.name)) return undefined;
    const eager = prepared?.tools.get(call.name);
    const original = eager ?? this.resolveCatalogTool(this.store.toolScope(run.id), prepared?.catalog, call.name);
    if (!original || original.definition.version !== call.version
      || (call.effect !== null && invocationDefinition(original, call.parameters, run.id).effect !== call.effect)
      || (original.binding ?? null) !== call.binding) return undefined;
    const current = eager ? this.currentTools(run).find(({ definition, binding }) =>
      sameToolContract(original.definition, definition) && binding === original.binding) : original;
    if (!current || (call.hostApproval && (current.kind !== "scoped" || !current.provider.prepareHostApproval))) return undefined;
    const definition = invocationDefinition(current, call.parameters, run.id);
    return call.effect === null || definition.effect === call.effect ? { ...current, definition } : undefined;
  }

  private async executeTool(run: ClaimedRun, call: ToolCallRecord, control: AbortSignal): Promise<"complete" | "delegated" | "waiting"> {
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
    const timeout = offer?.provider.timeoutMs?.(call.name, call.parameters, run.id) ?? 25_000;
    const signal = AbortSignal.any([control, AbortSignal.timeout(timeout)]);
    const context = this.store.toolContext(run.id, call.id, signal);
    const prepareApproval = offer?.kind === "scoped" && offer.provider.prepareHostApproval?.bind(offer.provider);
    if (!context || !offer || offer.definition.effect === "user_input" || !this.registry.valid(offer, call.parameters) || preparationFailure
      || (call.hostApproval && (!prepareApproval || !this.store.parkHostTool || !context.hostExecution))) {
      if (!this.store.tools.denyUnstartedCall(call.id, JSON.stringify(preparationFailure
        ? { error: "desktop_unavailable", message: preparationFailure, next: "Use a non-desktop tool if available." }
        : { error: "tool_unavailable", next: "Check the current tools and arguments. Request access through an available authorization tool if needed." }))) {
        throw new Error("Tool was already claimed");
      }
      return "complete";
    }
    if (!this.store.tools.beginCall(call.id)) throw new Error("Tool was already claimed");
    try {
      if (call.hostApproval && offer.kind === "scoped" && prepareApproval) {
        const approval = await withDeadline(prepareApproval({ definition: offer.definition, binding: offer.originalBinding ?? offer.binding },
          call.parameters, context), signal);
        signal.throwIfAborted();
        this.store.parkHostTool!(run, call.id, parseHostWait({ ...approval, kind: "approval" }));
        return "waiting";
      }
      const result = await withDeadline(this.registry.execute(offer, call.parameters, context), signal);
      signal.throwIfAborted();
      if (!this.store.toolContext(run.id, call.id, signal)) throw new Error("Run permission was removed");
      if (result.subagent) {
        const outcome = this.store.applySubagent(run, call.id, result.subagent, child => this.canSteerConversation(child));
        if (result.subagent.action === "start") this.wake();
        if ("stopped" in outcome && outcome.stopped) this.cancel(outcome.stopped.id, outcome.stopped.pause);
        return outcome.waiting ? "waiting" : "complete";
      }
      if (result.wait) {
        if (!context.hostExecution || !this.store.parkHostTool) throw new Error("Host tool waits require a trusted execution");
        this.store.parkHostTool(run, call.id, parseHostWait(result.wait));
        return "waiting";
      }
      if (result.delegation && offer.definition.effect === "handoff" && call.name === "delegate") {
        return this.store.completeDelegation(run.id, call.id, result.delegation) ? "delegated" : "complete";
      }
      const artifact = result.artifact && this.saveArtifact(run, call.id, result.artifact);
      let content = artifact ? `Artifact ID: ${artifact.id}\n${result.content}` : result.content;
      const attachmentImage = (call.name === "read_artifact" || call.name === hostedAttachmentToolName) && result.image;
      const textOnly = (this.store.runModel(run.id)?.acceptsImages ?? this.runtime.acceptsImages?.(run.workerId)) === false;
      if (attachmentImage && textOnly) content = result.imageFallbackContent
        ?? "The selected model cannot see this image. Tell the user to select a model that supports images or provide a text description.";
      const image = result.image && (attachmentImage
        ? !textOnly && result.image.byteLength <= maxUploadBytes && imageMediaType(result.image)
        : !textOnly && validComputerFrame(result.image))
        ? Buffer.from(result.image).toString("base64") : undefined;
      if (content.length > maxStoredToolResult) {
        const suffix = "\n[Provider output exceeded the retained result limit.]";
        content = content.slice(0, maxStoredToolResult - suffix.length).toWellFormed() + suffix;
      }
      let references = result.memoryReferences;
      if (!context.hostExecution && call.name === "search_bot_memory" && !references) {
        references = JSON.parse(result.content).matches;
        if (!Array.isArray(references)) throw new Error("Missing Bot memory references");
      }
      if (references && (!Array.isArray(references) || !references.every(note => note && typeof note.id === "string"
        && Number.isInteger(note.version) && note.version > 0 && typeof note.text === "string"))) {
        throw new Error("Invalid Bot memory references");
      }
      this.store.finishTool(call.id, "complete", content.toWellFormed(), artifact, image, references);
    } catch (error) {
      // Startup recovery classifies an executing tool as an unknown outcome.
      if (this.stopping && control.aborted) throw error;
      if (error instanceof ToolNotDispatched) {
        this.store.finishTool(call.id, "failed", error.message.slice(0, 8192).toWellFormed());
        return "complete";
      }
      if (error instanceof ComputerBackendChanged) {
        this.store.finishTool(call.id, "failed", "The desktop backend changed before this tool executed.");
        throw error;
      }
      if (offer.definition.effect === "write" || offer.definition.effect === "desktop") {
        this.store.finishTool(call.id, "unknown", "The tool outcome is unknown. Do not retry automatically.");
        throw new UnknownToolOutcome();
      }
      this.report(error, run.id, "tool_execution_failed", "tool");
      this.store.finishTool(call.id, "failed", JSON.stringify({
        error: "tool_read_failed", message: "The tool could not complete.", next: "Try an alternate granted tool or a more specific query. Explain any remaining blocker.",
        ...(error instanceof ToolReadFailed && {
          ...(error.upstreamReason && { upstream_reason: error.upstreamReason }),
          ...(error.upstreamCode && { upstream_code: error.upstreamCode }),
        }),
      }));
    }
    return "complete";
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
    if (bytes.byteLength > (value.bytes ? maxDownloadedArtifactBytes : 100_000)) throw new Error("Artifact is too large");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    this.artifacts.put(id, bytes);
    return { id, runId: run.id, groupId: run.groupId, name, mediaType: value.mediaType, size: bytes.byteLength, sha256, intermediate: value.intermediate,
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
