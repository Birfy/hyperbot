import { createHash } from "node:crypto";
import type { ModelBudgetGrant } from "./usage.js";
import type { Artifact, ArtifactReference, AutomationSource, BotModel, ComputerInput, ContextStrategy, Delegation, ExecutionRequest, ExecutionResult, HostExecutionRequest, Memory, MemoryEdit,
  MemoryRevision, MemorySettings, MemorySource, MemoryVisibility, NativeToolResume, ResultDelivery, RunHooks, ToolDefinition,
  HostToolCatalogReference, ToolCatalogEntry, WorkerToolReply } from "@hyperbot/contracts";
import type { ContextCompressor, SummarizeContext } from "./context.js";
import type { AttachmentTextReader, AuthorizationPolicy, ConnectorTransport, DesktopArchives, GroupTeamPlanner, HandoffPolicy, IdentityProvider, MessageRouter,
  ModelCatalog, PortableArtifactStore, PortableMemoryStore, SchedulePoller, ScheduleSource, StorageAdapter, WebhookIngress } from "./server-extension.js";
import { pluginCollection, pluginService, type BackgroundRunner } from "@hyperbot/runtime";
export { materializeContext, estimateContextTokens, RecentTurns, RollingSummary, maxRollingSummarySources,
  type ContextCompressor, type ContextSummary, type SummarizeContext } from "./context.js";
export type { ApplicationSubject, AttachmentTextReader, AuthorizationPolicy, ConnectorAccount, ConnectorTransport,
  DesktopArchives, GroupTeamPlanner, HandoffPolicy, IdentityProvider, MessageRouter, ModelCatalog,
  PortableArtifactStore, PortableMemoryStore, SchedulePoller, ScheduleSource, ServerExtensionV1, StorageAdapter, StoredMemory,
  VerifiedTriggerEvent, WebhookIngress } from "./server-extension.js";

export interface ExecutionTarget {
  executionId: string;
  workerId?: string;
  signal?: AbortSignal;
  nativeResume?: NativeToolResume;
  onReceiptRecovery?(startedMs: number, finishedMs: number): void;
  onOutput?(text: string, phase?: "opening"): void;
}

export interface AgentRuntime {
  readonly usesPersistentAgent?: boolean;
  workerId?(): Promise<string | null>;
  workerVersion?(workerId: string): { protocol: number; agentCore?: string; toolCatalog?: 1 } | undefined;
  acceptsImages?(workerId: string | undefined): boolean | undefined;
  defaultModel?(workerId: string | undefined): BotModel | undefined;
  execute(request: ExecutionRequest, target?: ExecutionTarget): Promise<ExecutionResult>;
  validateContinuation?(runId: string, continuation: string, workerId?: string, target?: ExecutionTarget): Promise<void>;
  resume?(runId: string, continuation: string, replies: WorkerToolReply[], target?: ExecutionTarget): Promise<ExecutionResult>;
  discard?(runId: string, continuation: string, workerId?: string): Promise<void>;
  cancel?(runId: string, workerId?: string): Promise<void>;
  cancelExecution?(runId: string, executionId: string, workerId?: string, options?: { executionOnly?: boolean }): Promise<void>;
}

/** The original execution state is unavailable for resumption. */
export class ContinuationUnavailable extends Error {}

/** The backend was unavailable before it accepted the dispatch. The queue may retry it. */
export class WorkerUnavailable extends Error {}

/** The execution was interrupted. The queue treats its outcome as uncertain. */
export class WorkerInterrupted extends Error {
  constructor(readonly code: "worker_disconnected" | "worker_timeout", cause?: unknown) {
    super(code, { cause });
  }
}

export interface McpEndpoint {
  name: string;
  url: string;
  authorization?: string;
  transport?: "streamable-http" | "sse";
}

export interface McpStdioEndpoint {
  name: string;
  transport: "stdio";
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}

export type McpConnection = McpEndpoint | McpStdioEndpoint;

export interface McpCatalogTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  revision: string;
}

export interface McpCatalogResource {
  uri: string;
  description: string;
  revision: string;
}

export interface McpCallReply {
  status: "completed" | "changed" | "unavailable" | "failed";
  content: string;
  errorCode?: string | null;
}

export type SkillResource = { path: string; content: string };

export interface AgentCoreRuntime extends AgentRuntime {
  compactContext: SummarizeContext;
  extractMemory(statements: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant): Promise<number[]>;
  reviewMemory?(text: string, existing: string[], signal?: AbortSignal, model?: BotModel,
                usageHost?: ModelBudgetGrant): Promise<MemoryReview>;
  rankMemory?(query: string, documents: string[], signal?: AbortSignal): Promise<number[]>;
  listModels: ModelCatalog["list"];
  discoverSkills?(query: string, skills: readonly { name: string; description: string }[], signal: AbortSignal): Promise<string[]>;
  loadSkill?(name: string, markdown: string, signal: AbortSignal, resources?: readonly SkillResource[]):
    Promise<{ description: string; content: string; resources?: SkillResource[] }>;
  readWebpage?(url: string, signal: AbortSignal, extended?: boolean):
    Promise<{ status: "ok" | "unavailable"; reason?: string | null; httpStatus?: number | null; url: string; title: string; text: string; truncated: boolean }>;
  downloadPublicFile?(url: string, signal: AbortSignal):
    Promise<{ status: "ok"; name: string; bytes: Uint8Array } | { status: "webpage" | "too_large" | "unavailable" }>;
  readAttachment?(format: "pdf" | "docx" | "xlsx" | "pptx" | "zip" | "mp3" | "wav", bytes: Uint8Array, offset: number, signal: AbortSignal, member?: string, scope?: string):
    Promise<{ text: string; nextOffset: number | null; preview?: Uint8Array }>;
  discoverMcp?(server: McpConnection, names: readonly string[], signal: AbortSignal): Promise<McpCatalogTool[]>;
  invokeMcp?(server: McpConnection, tool: Pick<McpCatalogTool, "name" | "revision">,
             parameters: Record<string, unknown>, signal: AbortSignal): Promise<McpCallReply>;
  discoverMcpResources?(server: McpConnection, uris: readonly string[], signal: AbortSignal): Promise<McpCatalogResource[]>;
  readMcpResource?(server: McpConnection, resource: Pick<McpCatalogResource, "uri" | "revision">, signal: AbortSignal): Promise<McpCallReply>;
}

export const agentServices = Object.freeze({
  runtime: pluginService<AgentCoreRuntime>("agent-runtime"),
  nativeContext: pluginService<ContextCompressor>("native-context-compressor"),
  nativeModels: pluginService<ModelCatalog>("native-model-catalog"),
  context: pluginService<ContextCompressor>("context-compressor"),
  models: pluginService<ModelCatalog>("model-catalog"),
  memoryRecall: pluginService<MemoryRetriever>("memory-recall"),
  memoryCapture: pluginService<MemoryCapture | null>("memory-capture"),
});

export interface ComputerShellTool {
  readonly definition: ToolDefinition & { name: "computer_shell"; effect: "desktop" };
  readonly timeoutMs: number;
  execute(parameters: Record<string, unknown>, run: (command: string) => Promise<string>): Promise<ToolResult>;
}

export const platformServices = Object.freeze({
  computerShell: pluginService<ComputerShellTool>("computer-shell"),
  computerBackend: pluginService<Readonly<{ backend: ComputerBackend; revision?: string }> | null>("computer-backend"),
  desktopArchives: pluginService<DesktopArchives>("desktop-archives"),
  connectorTransport: pluginService<ConnectorTransport | null>("connector-transport"),
});

export const storageServices = Object.freeze({
  memoryAdapter: pluginService<StorageAdapter<PortableMemoryStore>>("memory-storage-adapter"),
  artifactAdapter: pluginService<StorageAdapter<PortableArtifactStore>>("artifact-storage-adapter"),
});

export const accessServices = Object.freeze({
  identity: pluginService<IdentityProvider>("application-identity"),
  authorization: pluginService<AuthorizationPolicy>("application-authorization"),
});

/** A server-installed binding from an authenticated subject to its execution profile. */
export interface HostExecutionProfile {
  id: string;
  version: string;
  botId: string;
  appId: string | null;
  userId: string;
  modelRoutes?: readonly HostModelRoute[];
  toolCatalogs?: readonly HostToolCatalogReference[];
  submittedToolCatalogs?: readonly HostToolCatalogReference[];
}

export type HostModelRoute = {
  id: string;
  version: string;
  baseUrl: string;
  apiKey: string;
} & (
  | { mode?: "fixed"; model: BotModel }
  /** Use the submitted model and append /<externalId>/v1 to the gateway base. */
  | { mode: "execution"; model?: never }
);

export const hostExecutionProfiles = pluginService<readonly HostExecutionProfile[]>("host-execution-profiles");

export const groupServices = Object.freeze({
  router: pluginService<MessageRouter>("group-router"),
  team: pluginService<GroupTeamPlanner>("group-team-planner"),
  handoff: pluginService<HandoffPolicy>("group-handoff-policy"),
  publisher: pluginService<ResultPublisher>("group-result-publisher"),
});

export const automationServices = Object.freeze({
  scheduleCandidates: pluginService<ScheduleSource>("schedule-candidates"),
  schedulePoller: pluginService<SchedulePoller>("schedule-poller"),
  scheduleDispatch: pluginService<ScheduleDispatch>("schedule-dispatch"),
  scheduleRunner: pluginService<ScheduleRunner>("schedule-runner"),
  conversationSchedules: pluginService<ConversationSchedules>("conversation-schedules"),
  nativeWebhookIngress: pluginService<WebhookIngress>("native-webhook-ingress"),
  webhookIngress: pluginService<WebhookIngress>("webhook-ingress"),
});

/** Admit a currently due candidate through the host's transactional scheduler. */
export type ScheduleDispatch = (id: string, now: number, activeSince: number) => boolean;
export type ScheduleRunner = (options: {
  clock?: () => number;
  interval?: number;
  wake(): void;
  report(error: unknown): void;
}) => BackgroundRunner;

export const toolServices = Object.freeze({
  local: pluginService<ToolProvider>("local-tools"),
  memory: pluginService<ToolProvider>("bot-memory-tools"),
  memorySearch: pluginService<ScopedToolProvider>("bot-memory-search"),
  handoff: pluginService<ScopedToolProvider>("handoff-tools"),
  attachments: pluginService<ScopedToolProvider>("attachment-tools"),
  registered: pluginCollection<ToolProvider>("registered-tools"),
  scoped: pluginCollection<ScopedToolProvider>("scoped-tools"),
  attachmentReader: pluginService<AttachmentTextReader>("attachment-text-reader"),
});

export interface ToolScope {
  explicitSkill?: string;
  runId: string;
  botId: string;
  userId: string;
  appId: string | null;
  groupId: string | null;
  conversationId?: string | null;
  triggerSource?: AutomationSource | null;
  hostExecution?: { externalId: string; contextRevision: string; toolCatalog?: HostToolCatalogReference };
}

export type RunHookSelection = Pick<RunHooks, "guidance" | "deniedTools">;
export type RunHookProvider = (scope: Readonly<ToolScope>, offeredTools: readonly string[]) => Readonly<Partial<RunHookSelection>> | undefined;
export type ResolveRunHooks = (scope: Readonly<ToolScope>, offeredTools: readonly string[]) => RunHooks | undefined;

export const runHookServices = Object.freeze({
  policies: pluginCollection<RunHookProvider>("agent-run-hooks"),
});

export interface SteeringPolicy {
  id: string;
  version: string;
  permits(scope: Readonly<ToolScope>): boolean;
}

export const steeringServices = Object.freeze({
  policy: pluginService<SteeringPolicy>("agent-steering-policy"),
});

export interface ToolContext extends ToolScope {
  callId: string;
  signal: AbortSignal;
}

export const conversationScheduleTool = "schedule_follow_up";

export interface ConversationSchedules {
  accepts(scope: Readonly<ToolScope>): boolean;
  /** Register the approved call's persisted schedule and return its durable tool result. */
  register(context: Readonly<ToolContext>): string;
}

export const maxDesktopArtifactBytes = 8 * 1024 * 1024;
export const maxDownloadedArtifactBytes = 32 * 1024 * 1024;
export const desktopHomeArchiveFormat = "desktop-home-tar-v1";

export class ToolNotDispatched extends Error {}

/** A read tool explicitly failed after dispatch and can supply a bounded diagnostic. */
export class ToolReadFailed extends Error {
  constructor(readonly upstreamReason: string, readonly upstreamCode?: string) {
    super("The tool returned an error.");
  }
}

export type DeferredHostTool =
  | { kind: "job" | "invocation"; reference: string; timeoutMs?: number }
  | { kind: "child"; request: HostExecutionRequest; timeoutMs?: number };

export type SubagentCommand =
  | { action: "start"; mode: "spawn" | "fork"; role: "research" | "review"; name: string; task: string; artifactIds: string[] }
  | { action: "list" }
  | { action: "wait" | "interrupt"; name: string }
  | { action: "message"; name: string; text: string };

export interface ToolResult {
  subagent?: SubagentCommand;
  /** Notes exposed to the model. The host revalidates these references before continuation. */
  memoryReferences?: readonly { id: string; version: number; text: string }[];
  content: string;
  artifact?: Pick<Artifact, "name" | "mediaType"> & { intermediate?: boolean } & ({ text: string; bytes?: never } | { bytes: Uint8Array; text?: never });
  delegation?: Delegation;
  image?: Uint8Array;
  imageFallbackContent?: string;
  wait?: DeferredHostTool;
}

export interface ToolProvider {
  /** True only when this invocation can produce a private artifact confined to the same run. */
  producesIntermediate?(name: string, parameters: Readonly<Record<string, unknown>>, runId: string): boolean;
  timeoutMs?(name: string, parameters: Readonly<Record<string, unknown>>, runId: string): number | undefined;
  /** Stable identity of this implementation within its server extension. */
  readonly implementation?: Readonly<{ id: string; version: string }>;
  definitions(): readonly ToolDefinition[];
  supports?(name: string): boolean;
  available?(name: string, scope: ToolScope): boolean;
  execute(name: string, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface BoundTool { definition: ToolDefinition; binding: string }

export interface BoundToolCatalogEntry { entry: ToolCatalogEntry; binding: string }

export interface ScopedToolCatalog {
  /** List only the descriptors granted to this scope and catalog version. */
  list(scope: ToolScope, catalog: HostToolCatalogReference): readonly BoundToolCatalogEntry[];
  /** Recheck this scope before returning the requested schema. */
  resolve(scope: ToolScope, catalog: HostToolCatalogReference, name: string): BoundTool | undefined;
}

export function toolSchemaDigest(schema: ToolDefinition["parameters"]): string {
  const canonical = JSON.stringify(schema, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

export interface ScopedToolProvider {
  timeoutMs?(name: string, parameters: Readonly<Record<string, unknown>>, runId: string): number | undefined;
  readonly implementation?: Readonly<ContextStrategy>;
  definitions(scope: ToolScope): readonly BoundTool[];
  catalog?: ScopedToolCatalog;
  /** Declare a host-managed approval for a write. This prepares a request without performing the write. */
  prepareHostApproval?(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext):
    Promise<{ reference: string; timeoutMs?: number }>;
  execute(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface ArtifactStore {
  put(id: string, bytes: Uint8Array): void;
  read(id: string): Uint8Array;
}

export type ResultPublication = { delivery: Readonly<ResultDelivery> } & (
  { kind: "message"; text: string } | { kind: "artifact"; artifact: Readonly<ArtifactReference> }
);

export interface ResultPublisher {
  readonly id: string;
  readonly version: string;
  /** Publish through the supplied transaction-bound group sink and return its message ID. */
  publish(publication: Readonly<ResultPublication>, commit: () => string): string;
}

export const desktopBrowserRoles = ["button", "link", "checkbox", "radio", "tab", "menuitem", "option"] as const;
export type DesktopBrowserRole = typeof desktopBrowserRoles[number];
export type DesktopBrowserCommand =
  | { operation: "tabs" }
  | { operation: "inspect"; tab_id: string }
  | { operation: "open"; url: string }
  | { operation: "click"; tab_id: string; expected_url: string; name: string; role: DesktopBrowserRole }
  | { operation: "fill"; tab_id: string; expected_url: string; name: string; text: string };

export type ComputerShellRequest = { runId: string; command: string };

export interface ComputerBackend {
  readonly shellAvailable?: boolean;
  runShell?(id: string, request: ComputerShellRequest, signal?: AbortSignal): Promise<string>;
  readonly width: number;
  readonly height: number;
  readonly browserAvailable?: boolean;
  /** Stable across compatible restarts. Return undefined while an external backend has not been identified. */
  checkpointRevision?(): string | undefined;
  running(): Promise<string[]>;
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  snapshot(id: string, signal?: AbortSignal): Promise<Uint8Array>;
  readWindow?(id: string, application: string | null, signal?: AbortSignal): Promise<string>;
  browser?(id: string, action: DesktopBrowserCommand, signal?: AbortSignal): Promise<string>;
  input(id: string, action: ComputerInput, signal?: AbortSignal): Promise<void>;
  clearClipboard(id: string): Promise<void>;
  exportFile?(id: string, path: string, signal?: AbortSignal): Promise<Uint8Array>;
  stageArtifact?(id: string, runId: string, artifact: Pick<Artifact, "id" | "name">,
                 bytes: Uint8Array, signal?: AbortSignal): Promise<string>;
}

export type MemoryReview = { kind: "add" | "skip" } | { kind: "replace"; index: number };
export type CapturedMemoryChange = { text: string; replace?: Pick<Memory, "id" | "version"> };

export interface MemoryStore {
  listMemories(botId: string, limit?: number, visibility?: MemoryVisibility): Memory[];
  memoryRevision?(): number;
  searchMemories?(botId: string, query: string, visibility?: MemoryVisibility): Memory[];
  /** Stream the full visible corpus for an explicit Bot search. */
  iterateMemories?(botId: string, visibility?: MemoryVisibility): Iterable<Memory>;
  /** Include relevant older entries alongside the recent candidates for the same Bot and visibility. */
  recallCandidates?(botId: string, input: string, recentLimit: number, visibility?: MemoryVisibility): Memory[];
  addMemory(botId: string, text: string, settings?: MemorySettings, source?: MemorySource): Memory;
  updateMemory(botId: string, memoryId: string, edit: MemoryEdit, source?: MemorySource): Memory | "conflict" | undefined;
  deleteMemory(botId: string, memoryId: string, source?: MemorySource): boolean;
  deleteMemoryIfVersion?(botId: string, memoryId: string, expectedVersion: number, source?: MemorySource): boolean | "conflict";
  findMemories(botId: string, exactTextOrId: string): Memory[];
  memoryHistory(botId: string, memoryId: string): MemoryRevision[];
  /** Apply a background capture batch once, even if its caller loses the completion receipt. */
  captureMemories?(botId: string, texts: readonly string[], source: MemorySource & { runId: string }): void;
  /** Commit suggestions against same-Bot versions and write the capture receipt atomically. */
  reconcileCapturedMemories?(botId: string, changes: readonly CapturedMemoryChange[],
                             source: MemorySource & { runId: string }): void;
}

export interface MemoryCapture extends ContextStrategy {
  /** Return verbatim statements from the owner's message. The host validates the evidence before saving it. */
  extract(message: string, signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant): readonly string[] | Promise<readonly string[]>;
  /** Review one grounded statement against a bounded list of eligible private preferences. */
  review?(text: string, existing: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant): Promise<MemoryReview>;
}

export interface MemoryRetriever {
  semanticCandidates?(scope: { botId: string; visibility?: MemoryVisibility; query: string; signal: AbortSignal }):
    Promise<readonly { id: string; version: number }[]>;
  readonly implementation?: Readonly<ContextStrategy>;
  retrieve(input: string, candidates: readonly Memory[], signal?: AbortSignal): readonly string[] | Promise<readonly string[]>;
  /** Select the original entries when several candidates have the same text. */
  retrieveIds?(input: string, candidates: readonly Memory[], signal?: AbortSignal): readonly string[] | Promise<readonly string[]>;
}

export function memoryKeywordMatcher(input: string): (entry: Pick<Memory, "text" | "tags">) => boolean {
  const normalizedInput = input.toLocaleLowerCase();
  const words = normalizedInput.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const terms = new Set(words.slice(0, 128));
  for (const [, pair] of normalizedInput.matchAll(/(?=(\p{Script=Han}{2}))/gu)) {
    if (terms.size >= 128) break;
    if (pair) terms.add(pair);
  }
  const keywords = [...terms];
  return ({ text, tags }) => {
    const note = text.toLocaleLowerCase();
    const haystack = [note, ...tags.map((tag) => tag.toLocaleLowerCase())].join(" ");
    return keywords.some((term) => haystack.includes(term)) || (note.length >= 2 && normalizedInput.includes(note));
  };
}

export class KeywordMemories implements MemoryRetriever {
  readonly implementation = { id: "keyword", version: "1" };

  retrieve(input: string, candidates: readonly Memory[]): string[] {
    return this.rank(input, candidates).slice(0, 5).map(({ text }) => text);
  }

  retrieveIds(input: string, candidates: readonly Memory[]): string[] {
    return this.rank(input, candidates).map(({ id }) => id);
  }

  private rank(input: string, candidates: readonly Memory[]): Memory[] {
    const matches = memoryKeywordMatcher(input);
    const pinned = candidates.filter(({ pinned }) => pinned).slice(0, 2);
    const relevant = candidates.filter((item) => !pinned.includes(item) && matches(item));
    return [...pinned, ...relevant];
  }
}
export { usageServices, type ModelBudgetGrant, type ModelUsageLimit, type ModelUsagePolicy, type ModelUsageScope } from "./usage.js";
