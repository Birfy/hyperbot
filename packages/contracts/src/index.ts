export interface Bot {
  id: string;
  name: string;
  instructions: string;
  profileVersion?: number;
  hasAvatar?: boolean;
  shared?: true;
  modelId?: string;
}
export interface BotModel { id: string; acceptsImages: boolean }
export interface BotModelCatalog { defaultModelId: string; models: BotModel[] }
export interface BotShare {
  id: string; botId: string; applicationId: string; userId: string; grantedAt: string;
}
export interface BotCreateOptions {
  avatar?: string | null;
  enabledTools?: readonly string[];
  idempotencyKey?: string;
}
export interface BotEdit {
  name?: string;
  instructions?: string;
  avatar?: string | null;
  expectedVersion?: number;
  modelId?: string | null;
}
export interface Conversation { id: string; botId: string; preview?: string | null }
export type ConversationDetails =
  | (Conversation & { kind: "private"; ownerId: string; workspaceId: string })
  | (Group & { kind: "group"; workspaceId: string });
export type MemoryVisibility = "private" | "shared";
export interface MemorySettings { tags?: string[]; visibility?: MemoryVisibility; pinned?: boolean }
export interface MemoryEdit extends MemorySettings { text?: string; expectedVersion?: number }
export interface MemorySource {
  kind: "legacy" | "manual" | "conversation" | "agent";
  userId: string | null;
  runId: string | null;
  actionId: string | null;
}
export interface MemoryRevision {
  version: number;
  operation: "created" | "updated" | "deleted";
  at: string | null;
  source: MemorySource;
}
export interface Memory {
  id: string;
  botId: string;
  text: string;
  tags: string[];
  visibility: MemoryVisibility;
  pinned: boolean;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
  createdFrom: MemorySource;
  updatedFrom: MemorySource;
}
export interface LocalUser { id: string; name: string; kind?: "service"; operatorId?: string | null }
export interface ServicePrincipal extends LocalUser { kind: "service"; operatorId: string | null }
export type AppScope = "bots" | "groups" | "connections" | "computers" | "workspace";
export interface Workspace { id: string; name: string }
export type WorkspaceRole = "admin" | "member";
export interface WorkspaceProfile extends Workspace { role: WorkspaceRole }
export interface WorkspaceMember {
  id: string; name: string; kind: "user" | "service"; role: WorkspaceRole; removedAt: string | null;
}
export interface WorkspaceInvitation {
  id: string; workspaceId: string; applicationId: string; name: string; role: WorkspaceRole;
  expiresAt: string; status: "pending" | "expired" | "accepted" | "revoked";
}
export interface IssuedWorkspaceInvitation { invitation: WorkspaceInvitation; token: string }
export interface AcceptedWorkspaceInvitation extends IssuedApplicationCredential { user: LocalUser; workspace: WorkspaceProfile }
export interface Application { id: string; name: string; scopes: AppScope[]; workspaceId?: string }
export interface ApplicationRegistration extends Application { allowedOrigins: string[]; enabled: boolean }
export interface ApplicationCredential {
  id: string;
  applicationId: string;
  userId: string;
  label: string | null;
  createdAt: string | null;
  revokedAt: string | null;
}
export interface IssuedApplicationCredential { credential: ApplicationCredential; token: string }

export function parseApplicationOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\/[^/\s?#\\@]+\/?$/i.test(value)) return undefined;
  try { return new URL(value).origin; } catch { return undefined; }
}

export interface ConnectorToolkit { slug: string; name?: string; tools: string[]; triggers: string[] }
export interface AppConnection {
  id: string; toolkit: string; status: "active" | "revoked"; connectedAt: string;
  remoteRevocation?: "pending" | "confirmed";
}
export interface ConnectionLink { id: string; url: string; expiresAt: string }
export type ConnectionLinkStatus = { status: "pending" | "expired" } | { status: "active" | "revoked"; connectionId: string };
export interface ConnectionGrantSpec {
  botId: string;
  groupId?: string;
  tool: string;
  fixedArguments?: Record<string, string>;
}
export interface ConnectionGrant {
  id: string;
  connectionId: string;
  botId: string;
  groupId: string | null;
  tool: string;
  effect: "read" | "write";
  fixedArguments: Record<string, string>;
}
export interface AutomationDestination {
  conversationId?: string;
  groupId?: string;
  handoffBotId?: string;
}
interface SavedAutomationDestination {
  conversationId: string | null;
  conversationPreview?: string | null;
  groupId: string | null;
  handoffBotId: string | null;
}
export interface AutomationDestinations {
  conversations: Conversation[];
  groups: (Group & { handoffBots: GroupMember[] })[];
}
export type AutomationSource = "schedule" | "webhook" | "composio";
export interface AutomationSpecs {
  schedule: ScheduleSpec;
  webhook: WebhookSpec;
  composio: ConnectorTriggerSpec;
}
export interface AutomationRegistrations {
  schedule: Schedule;
  webhook: WebhookRegistration;
  composio: ConnectorTrigger;
}
export type AutomationLatestResult =
  | { at: string; runId: string; runState: RunState; replyDeliveryStatus?: ResultDelivery["status"] }
  | { at: string; occurrenceStatus: Exclude<ScheduleOccurrence["status"], "enqueued"> };
export interface ConnectorTriggerSpec extends AutomationDestination {
  connectionId: string;
  trigger: string;
  triggerConfig: Record<string, unknown>;
  name: string;
  botId: string;
  instruction: string;
  payloadFields?: string[];
}
export interface ConnectorTrigger extends SavedAutomationDestination {
  id: string;
  connectionId: string;
  trigger: string;
  name: string;
  botId: string;
  instruction: string;
  payloadFields: string[];
  enabled: boolean;
  remoteDisable?: "pending" | "confirmed";
  latestResult?: AutomationLatestResult | null;
}
export type WebhookAuthentication = "hmac-sha256" | "bearer";
export interface WebhookSpec extends AutomationDestination {
  name: string;
  botId: string;
  instruction: string;
  payloadFields?: string[];
  authentication?: WebhookAuthentication;
}
export interface WebhookRule extends SavedAutomationDestination {
  id: string;
  name: string;
  botId: string;
  instruction: string;
  payloadFields: string[];
  enabled: boolean;
  authentication?: WebhookAuthentication;
  latestResult?: AutomationLatestResult | null;
}
export interface WebhookRegistration { rule: WebhookRule; secret: string }
export type WebhookCreation = WebhookRegistration | { rule: WebhookRule; replayed: true };
export interface WebhookRotation { idempotencyKey: string; replacement: string }
export interface WebhookReceipt { runId: string; duplicate: boolean }
export interface AutomationDelivery {
  eventId: string;
  acceptedAt: string;
  runId: string;
  runState: RunState;
  runAttempt?: number;
  runError: string | null;
  replyDeliveryStatus?: ResultDelivery["status"];
  failureStage?: RunFailureStage;
  canRetry?: true;
}
export type ScheduleCadence = "once" | "daily" | "weekly" | "weekdays";
export interface ScheduleSpec extends AutomationDestination {
  name: string;
  botId: string;
  instruction: string;
  startAtLocal: string;
  timeZone: string;
  cadence: ScheduleCadence;
}
export interface Schedule extends Omit<ScheduleSpec, keyof AutomationDestination>, SavedAutomationDestination {
  id: string;
  enabled: boolean;
  nextRunAt: string | null;
  latestResult?: AutomationLatestResult | null;
}
export interface ScheduleOccurrence {
  id: string;
  scheduledAt: string;
  mode: "automatic" | "manual";
  status: "enqueued" | "missed" | "busy" | "authorization_revoked" | "capability_unavailable";
  runId: string | null;
  runState?: RunState;
  runAttempt?: number;
  runError?: string | null;
  replyDeliveryStatus?: ResultDelivery["status"];
  failureStage?: RunFailureStage;
  canRetry?: true;
}
export interface Group { id: string; name: string; ownerId: string }
export type MemberKind = "user" | "bot";
export interface GroupMember { kind: MemberKind; id: string; name: string; hasAvatar?: boolean; subjectKind?: "service" }

export type ComputerState = "disabled" | "sleeping" | "starting" | "ready" | "agent" | "takeover" | "fault";
export interface BotComputer {
  id: string; botId: string; state: ComputerState; width: number; height: number;
  leaseExpiresAt: string | null;
  runId: string | null;
  requiresLeaseForFrame?: true;
}
export interface ComputerLease {
  token: string; computerId: string; expiresAt: string; runAttempt?: number;
}
export interface ComputerTakeoverTarget { runId?: string; actionId?: string; expectedAttempt?: number }
export type ComputerInput =
  | { type: "move"; x: number; y: number }
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right"; count?: 1 | 2 }
  | { type: "scroll"; direction: "up" | "down"; amount: number }
  | { type: "key"; keys: string[] }
  | { type: "text"; text: string }
  | { type: "open_url"; url: string };
export type GroupRouteDecision =
  | { kind: "quiet"; botIds: [] }
  | { kind: "respond" | "multiple" | "coordinator"; botIds: string[] };
export interface GroupTeamProgress { total: number; completed: number; unavailable: number }
export interface MessageQuote { messageId: string; authorName: string; text: string }
export interface Message {
  id: string;
  conversationId: string;
  authorKind: MemberKind;
  authorSubjectKind?: "service";
  authorId: string;
  authorName: string;
  source?: "chat" | "webhook" | "schedule" | "composio" | "artifact";
  text: string;
  mentionedBotIds: string[];
  routing?: GroupRouteDecision;
  replyTo?: MessageQuote;
  artifacts?: ArtifactReference[];
  at: string;
  runId: string | null;
}
export interface GroupMessage extends Omit<Message, "conversationId"> { groupId: string }
export interface ConversationMember extends GroupMember { role: "owner" | "member"; joinedAt: string | null }
export interface MessageDispatch { message: Message; runs: Run[]; steering?: RunSteeringReceipt }
export interface ConversationPage {
  messages: Message[];
  runs: { sourceMessageId: string; run: Run }[];
  eventCursor: number;
  before: string | null;
}
export interface ConversationRunSnapshot { runs: Run[]; eventCursor: number }
export interface MessageEvent {
  id: number; at: string; conversationId: string; type: "conversation.message.created"; message: Message;
}
export interface GroupDispatch { message: GroupMessage; runs: Run[]; steering?: RunSteeringReceipt }
export interface GroupMessageInput {
  input: string;
  mentionedBotIds?: string[];
  handoffBotId?: string;
  artifactIds?: string[];
  replyToMessageId?: string;
  steerIfActive?: boolean;
}
export interface GroupChatPage {
  messages: GroupMessage[];
  runs: { sourceMessageId: string; run: Run }[];
  pendingDeliveries?: ResultDelivery[];
  eventCursor: number;
  before: string | null;
}
export interface GroupRunContext {
  source: GroupMessage;
  reply?: GroupMessage;
  runs: Run[];
}
export type GroupEvent = { id: number; groupId: string; at: string } & (
  | { type: "group.message.created"; message: GroupMessage }
  | { type: "group.run.state_changed"; run: Pick<Run, "id" | "botId" | "parentRunId" | "childRunId" | "state" | "attempt" | "teamProgress">; sourceMessageId: string }
  | { type: "group.run.output_changed"; runId: string; attempt?: number; change: RunOutputChange }
  | { type: "group.artifact.published"; artifact: Artifact }
);
export type GroupMembershipEvent = Pick<GroupEvent, "id" | "groupId" | "at"> & { type: "group.members.changed" };
export type GroupDeliveryEvent = Pick<GroupEvent, "id" | "groupId" | "at"> & {
  type: "group.run.delivery_changed";
  runId: string;
  delivery: Pick<ResultDelivery, "id" | "artifactId" | "status">;
};

export type RunState = "queued" | "running" | "waiting_user" | "waiting_computer" | "waiting_child" | "succeeded" | "failed" | "interrupted" | "cancelled";
export type RunFailureStage = "authorization" | "configuration" | "context" | "execution" | "human_input" | "tool" | "handoff" | "worker";
export interface RunQuery { before?: string; limit?: number; state?: RunState; includeEventCursor?: boolean }
export interface RunEventFilter { runId?: string; conversationId?: string }
export interface RunOptions { conversationId?: string; artifactIds?: readonly string[] }
export interface HostToolCatalogReference { id: string; version: string }
export interface HostToolSpec extends Omit<ToolDefinition, "effect" | "version"> {
  discover?: boolean;
  concurrencySafe?: boolean;
}
export const hostExecutionBodyLimit = 2 * 1024 * 1024;
export const hostExecutionProtectedInstructionsLimit = 96_000;
export const hostExecutionInputLimit = 64_000;
export interface HostExecutionRequest {
  version: 1;
  externalId: string;
  input: string;
  modelRoute?: string;
  model?: BotModel;
  toolCatalog?: HostToolCatalogReference;
  tools?: readonly HostToolSpec[];
  context: {
    revision: string;
    history: readonly (Turn & { id: string })[];
    protectedInstructions?: string;
    /** Put supplied history and new turns in the same Agent Core context window. */
    windowTokens?: number;
  };
  budget?: { maxModelCalls: number };
  toolResultLimits?: { inlineLimit?: number; pageSize?: number };
}
export interface HostExecution {
  externalId: string;
  contextRevision: string;
  modelRoute?: string;
  model?: BotModel;
  toolCatalog?: HostToolCatalogReference;
  run: Run;
  wait?: HostToolWait;
  waits?: HostToolWait[];
}

export type HostToolWait = {
  callId: string;
  kind: "approval" | "job" | "child";
  reference: string;
  expiresAt: string;
  requiresClaim?: true;
};
export interface HostToolResolution { ok: boolean; content: string; claimant?: string }
export interface HostToolInvocation {
  callId: string;
  modelToolCallId: string;
  name: string;
  parameters: Record<string, unknown>;
}
export interface Run {
  id: string;
  botId: string;
  conversationId: string | null;
  groupId: string | null;
  parentRunId: string | null;
  childRunId: string | null;
  botProfileVersion?: number;
  triggerSource?: AutomationSource | null;
  triggerName?: string | null;
  input: string;
  state: RunState;
  attempt?: number;
  output: string | null;
  outputPreview?: string | null;
  outputRevision?: number;
  teamProgress?: GroupTeamProgress;
  error: string | null;
}
export interface Subagent {
  id: string;
  name: string;
  role: "research" | "review";
  mode: "spawn" | "fork";
  state: RunState;
  output: string | null;
  error: string | null;
}

export interface RunSummary {
  subagents?: Subagent[];
  run: Run;
  botName: string;
  groupName: string | null;
  createdAt: string | null;
  canManage: boolean;
  canSteer?: true;
  failureStage?: RunFailureStage;
  delegated?: true;
  canRetryHandoff?: boolean;
  canRetryAutomation?: true;
}
export interface RunPage { items: RunSummary[]; before: string | null; eventCursor?: number }
export interface HyperbotHealth {
  status: "ready" | "worker_unavailable";
  queue: { active: number; limit: number; queued: number; waitingUser: number; waitingChild: number; waitingComputer?: number };
  unavailableStage?: "worker";
}
export interface RunOutputChange {
  revision: number;
  /** Text to append or replace the preview with, or null to clear it. */
  delta: string | null;
  replace?: true;
}

export type RunEvent = {
  id: number;
  runId: string;
  at: string;
} & ({ type: "run.state_changed"; state: RunState; attempt?: number; error?: string; failureStage?: RunFailureStage }
  | { type: "run.output_changed"; change: RunOutputChange }
  | { type: "run.delivery_changed"; delivery: Pick<ResultDelivery, "id" | "artifactId" | "status"> }
  | { type: "artifact.published"; artifactId: string }) | ActionInboxEvent;

/** Durable execution metadata. Its cursor is independent of the Bot event stream. */
export type ExecutionEvent = { id: number; runId: string; attempt: number; at: string } & (
  | { type: "run.state_changed"; state: RunState; error?: string; failureStage?: RunFailureStage }
  | { type: "tool.state_changed"; callId: string; modelToolCallId: string; name: string;
      status: "pending" | "ready" | "executing" | "complete" | "denied" | "failed" | "unknown" }
  | { type: "tool.waiting"; wait: HostToolWait }
  | { type: "tool.wait_resolved"; callId: string; ok: boolean }
  | { type: "model.call_started" | "model.call_denied"; executionId: string; callId: string;
      modelId: string | null; purpose: ModelCallPurpose }
  | { type: "model.usage_reported"; executionId: string; callId: string; purpose: ModelCallPurpose; usage:
      { status: "known"; inputTokens: number; outputTokens: number } | { status: "unknown" } }
);

export interface ToolDefinition {
  discovery?: "auto" | "eager" | "deferred";
  name: string;
  version: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: "read" | "write" | "user_input" | "desktop" | "handoff";
}
export interface ToolCatalogEntry extends Omit<ToolDefinition, "parameters" | "discovery"> {
  schemaDigest: string;
}
export interface BotTool extends ToolDefinition { enabled: boolean }

export interface ActionRequest {
  id: string;
  runId: string;
  botId: string;
  toolName: string;
  connectionId?: string;
  inputArtifact?: Pick<ArtifactReference, "id" | "name">;
  kind: "approval" | "clarification" | "takeover";
  status: "pending" | "approved" | "denied" | "answered" | "expired";
  parameters: Record<string, unknown>;
  expiresAt: string;
  resolution: ActionResolution | null;
  resolvedBy?: string;
  resolvedAt?: string;
}
export const gmailSearchTool = "request_gmail_search";
export type ActionSubmission = ActionResolution | { decision: "search_gmail"; connectionId: string };
export type ActionResolution = { decision: "approve" | "deny" } | { decision: "answer"; text: string };
export interface ActionInboxSnapshot { items: ActionRequest[]; eventCursor: number }
type ActionInboxEventKind = "action.required" | "action.resolved" | "action.expired";
export type ActionInboxEvent = {
  [Kind in ActionInboxEventKind]: { type: Kind; id: number; runId: string; actionId: string; at: string };
}[ActionInboxEventKind];

export const artifactImageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export const maxUploadBytes = 8 * 1024 * 1024;
export type ArtifactMediaType = "text/plain" | "text/markdown" | "application/octet-stream" | typeof artifactImageTypes[number];
export function isArtifactImage(value: string): value is typeof artifactImageTypes[number] {
  return artifactImageTypes.some((type) => type === value);
}
export interface Artifact {
  id: string;
  runId: string | null;
  name: string;
  mediaType: ArtifactMediaType;
  size: number;
  createdAt: string;
  groupId: string | null;
  published: boolean;
}
export interface ArtifactShare {
  id: string; artifactId: string; applicationId: string; userId: string; grantedAt: string;
}
export type ArtifactReference = Pick<Artifact, "id" | "name" | "mediaType" | "size">;
export interface ArtifactPreview {
  id: string;
  name: string;
  mediaType: "text/plain" | "text/markdown";
  text: string;
  truncated: boolean;
}
export interface ResultDelivery {
  id: string;
  runId: string;
  groupId: string;
  artifactId: string | null;
  status: "pending" | "published";
  attempts: number;
  publisher: { id: string; version: string } | null;
  messageId: string | null;
  createdAt: string;
  publishedAt: string | null;
}
export interface Delegation {
  botId: string;
  instruction: string;
  summary: string;
  artifactIds: string[];
  publicReply?: string;
}

export interface Turn {
  input: string;
  output: string;
}

export type GroupHistoryMessage = Pick<GroupMessage, "authorKind" | "authorName" | "text">;
export type ContextSource = { id: string } & (
  { kind: "turn"; value: Turn } | { kind: "group_message"; value: GroupHistoryMessage }
);
export type ContextFragment = { kind: "source"; sourceId: string }
  | { kind: "summary"; sourceIds: string[]; text: string };
export interface ContextModelInput {
  history: Turn[];
  groupHistory?: GroupHistoryMessage[];
  historySummaries?: string[];
}
export interface ContextStrategy { id: string; version: string }
export interface MemoryRecall {
  strategy?: ContextStrategy;
  selectedCount: number;
  fallback?: { from?: ContextStrategy };
}
export interface RunContext {
  runId: string;
  attempt: number;
  strategy: ContextStrategy;
  fallbackFrom?: ContextStrategy;
  tokenBudget: number;
  estimatedTokens: number;
  fragments: ContextFragment[];
  createdAt: string;
  modelHistory: ContextModelInput;
  sourceRevision?: string;
  model?: BotModel;
  memoryRecall?: MemoryRecall;
}

export interface AgentHostGrant {
  url: string;
  token: string;
  executionId: string;
  sessionId?: string;
  principalId: string;
  principalName: string;
  receivedAt: string;
  groupId?: string;
  modelConnection?: { baseUrl: string; apiKey: string };
}

export interface RunSteeringReceipt {
  id: string;
  runId: string;
  attempt: number;
  text: string;
  createdAt: string;
  receivedAt: string | null;
  status: "pending" | "received" | "not_received" | "unconfirmed";
}

export interface RunHooks {
  revision: string;
  guidance: string[];
  deniedTools: string[];
}

export interface ExecutionRequest extends ContextModelInput {
  runHooks?: RunHooks;
  protocol: 1;
  runId: string;
  bot: Pick<Bot, "id" | "name" | "instructions">;
  botProfileVersion?: number;
  model?: BotModel;
  input: string;
  protectedInstructions?: string;
  triggerSource?: AutomationSource;
  memories: string[];
  handoff?: { fromBotId: string; output: string };
  inputArtifacts?: ArtifactReference[];
  quotedMessage?: MessageQuote;
  tools?: ToolDefinition[];
  toolCatalog?: HostToolCatalogReference & { entries: readonly ToolCatalogEntry[] };
  agentHost?: AgentHostGrant;
  steeringRevision?: string;
  replyPacing?: "adaptive-v1";
  nativeWindowTokens?: number;
  hostHistory?: Turn[];
  nativeFinalization?: "final_answer";
  nativeToolIterations?: number;
  teamDrafts?: { author: string; output?: string; status: "available" | "unavailable" }[];
}

export interface WorkerToolCall {
  interruptId: string;
  callId: string;
  name: string;
  parameters: Record<string, unknown>;
}

export interface WorkerToolReply {
  interruptId: string;
  ok: boolean;
  content: string;
  imageRef?: string;
}

export interface NativeToolResume {
  request: ExecutionRequest;
  agentHost: AgentHostGrant;
  previousExecutionId: string;
}

export type ExecutionResult = {
  protocol: 1;
  runId: string;
} & ({ output: string } | { continuation: string; tools: WorkerToolCall[]; durable?: true });

export const isTerminal = (state: RunState): boolean =>
  state === "succeeded" || state === "failed" || state === "interrupted" || state === "cancelled";

export type ModelCallPurpose = "agent" | "context_compaction" | "memory_capture" | "reply_opening";
export type UsageDimension = "bot" | "model" | "purpose" | "day";
export interface UsageCounts {
  calls: number;
  measuredCalls: number;
  unknownCalls: number;
  unreportedCalls: number;
  deniedCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageReport {
  totals: UsageCounts;
  buckets: (UsageCounts & { key: string | null })[];
}

export interface UsageQuery {
  from?: string;
  to?: string;
  botId?: string;
  groupBy?: UsageDimension;
}
