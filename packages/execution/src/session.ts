import type { AgentRuntime, ArtifactStore, ContextCompressor, MemoryCapture, MemoryRetriever, MemoryStore,
  ResolveRunHooks, SchedulePoller, ScheduleRunner, SteeringPolicy } from "@hyperbot/core";
import type { RunFailureStage } from "@hyperbot/contracts";
import { MemoryArtifactStore } from "@hyperbot/persistence/artifacts";
import { failureStage } from "@hyperbot/persistence/run-diagnostics";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { BackgroundRunner } from "@hyperbot/runtime";
import { createAgentStateChannel, type AgentStateChannelFactory } from "./agent-channel.js";
import type { ComputerService } from "./computers.js";
import { ContextBuilder } from "./context.js";
import { createMemoryCaptureRunner, type MemoryCaptureRunner } from "./memory-capture.js";
import { Queue } from "./run-queue.js";
import { createRunTools, type RunToolOptions } from "./tool-plugins.js";
import type { ScopedToolProvider } from "@hyperbot/core";
import { createHostExecutions } from "./host-execution.js";

export type QueueFactory = (...args: ConstructorParameters<typeof Queue>) => Pick<Queue, keyof Queue>;
export const createQueue: QueueFactory = (...args) => new Queue(...args);

export interface ExecutionSessionOptions extends RunToolOptions {
  queueFactory?: QueueFactory;
  agentStateChannel?: AgentStateChannelFactory;
  resolveRunHooks?: ResolveRunHooks;
  steeringPolicy?: SteeringPolicy;
  replyPacing?: "adaptive-v1" | "off";
  nativeWindowTokens?: number;
  nativeFinalization?: "final_answer";
  nativeToolIterations?: number;
  store: RuntimeStore;
  runtime: AgentRuntime;
  compressor: ContextCompressor;
  memories: MemoryStore;
  retriever: MemoryRetriever;
  memoryCapture?: MemoryCapture;
  memoryCaptureRunner?: MemoryCaptureRunner | null;
  clock?: () => number;
  schedulePollMs?: number;
  shutdownDrainMs?: number;
  scheduleSource?: SchedulePoller;
  scheduleRunner?: ScheduleRunner;
  maxActiveRuns?: number;
  artifacts?: ArtifactStore;
  connector?: ScopedToolProvider;
  computers?: ComputerService;
}

export interface ExecutionReports {
  queueError?(error: unknown, code?: string, stage?: RunFailureStage): void;
  scheduleError?(error: unknown): void;
  memoryError?(runId?: string): void;
}

export function createExecutionSession({ store, queueFactory = createQueue, agentStateChannel, runtime, compressor, memories, retriever,
  memoryCapture, memoryCaptureRunner, resolveRunHooks, steeringPolicy, replyPacing, nativeWindowTokens, nativeFinalization, nativeToolIterations, clock = Date.now, schedulePollMs, scheduleSource, scheduleRunner,
  shutdownDrainMs = 5_000, maxActiveRuns, connector, computers: installedComputers, artifacts = new MemoryArtifactStore(),
  ...toolOptions }: ExecutionSessionOptions, reports: ExecutionReports = {}) {
  const features = store.features;
  const computers = features.enabled("desktop-cua") ? installedComputers : undefined;
  const memoryEnabled = features.enabled("bot-memory");
  const { registry: tools, desktopTools, desktopBinding } = createRunTools({ store, memories, retriever, artifacts, computers,
    connector: features.enabled("app-connections") ? connector : undefined }, toolOptions);
  const stateChannel = runtime.usesPersistentAgent
    ? agentStateChannel ? agentStateChannel(steeringPolicy) : createAgentStateChannel(store, steeringPolicy)
    : undefined;
  const agentState = stateChannel?.bridge;
  const captureFactory = memoryCaptureRunner === undefined && memoryCapture
    ? createMemoryCaptureRunner(store, memories, memoryCapture) : memoryCaptureRunner;
  const capture = memoryEnabled ? captureFactory?.({
    report: (id) => reports.memoryError?.(id),
    openBudget: agentState ? (job) => agentState.openBudget({ job }) : undefined,
  }) : undefined;
  const queue = queueFactory(store, runtime, new ContextBuilder(compressor, features.enabled("context-history")),
    memoryEnabled ? memories : undefined, retriever, (error, runId, code, stage) => {
      if (runId) store.recordRunDiagnostic(runId, { event: "run.issue", code, failureStage: code ? failureStage(code, stage) : stage });
      else reports.queueError?.(error, code, stage);
    }, tools, artifacts, maxActiveRuns, agentState, desktopTools, resolveRunHooks, agentState ? steeringPolicy : undefined,
    agentState && replyPacing === "adaptive-v1" ? replyPacing : undefined, agentState ? nativeWindowTokens : undefined,
    agentState ? nativeFinalization : undefined, agentState ? nativeToolIterations : undefined);

  let schedules: BackgroundRunner | undefined;
  let preparation: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const shutdown = new AbortController();
  return {
    queue, tools, artifacts, computers, resumable: !!agentState, capturesMemory: !!capture,
    hostExecutions: agentState ? createHostExecutions(store, queue, shutdown.signal) : undefined,
    prepare() {
      if (closing) return Promise.reject(new Error("Execution session is closed"));
      return preparation ??= (async () => {
        await stateChannel?.start();
        if (features.enabled("schedules")) {
          const factory = scheduleRunner ?? (await import("@hyperbot/automation")).createScheduleRunner(scheduleSource ?? store.schedules,
            (id, now, activeSince) => !!store.processScheduledRun(id, now, activeSince)?.runId);
          schedules = factory({ clock, interval: schedulePollMs, wake: () => queue.wake(), report: (error) => reports.scheduleError?.(error) });
        }
        if (!closing) queue.start(computers, desktopBinding);
      })();
    },
    startBackground() {
      if (closing) return;
      capture?.start();
      schedules?.start();
      if (agentState) queue.wake();
    },
    close() {
      return closing ??= (async () => {
        shutdown.abort();
        await preparation?.catch(() => {});
        const results = await Promise.allSettled([
          Promise.resolve().then(() => schedules?.stop()),
          Promise.resolve().then(() => capture?.stop()),
          Promise.resolve().then(() => queue.stop(shutdownDrainMs)),
        ]);
        results.push(...await Promise.allSettled([Promise.resolve().then(() => stateChannel?.stop())]));
        const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (failures.length) throw new AggregateError(failures, "Hyperbot background shutdown failed");
      })();
    },
  };
}
