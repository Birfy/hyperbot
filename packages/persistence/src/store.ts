import { GroupTeamStore, awaitingTeam } from "./group-team.js";
import type { SubagentCommand } from "@hyperbot/core";
import type { Subagent, GroupRouteDecision } from "@hyperbot/contracts";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AccessStore, localAdmin, localOwnerId, subjectManages, type Principal } from "./access.js";
import { Sqlite, migrateGroups, migrateV1, migrateWebhooks, migrateSchedules, migrateTools,
  migrateConnections, migrateConnectorTriggers, migrateComputers, migrateExecutionLeases, migrateWorkerBinding, migrateRunOutput,
  migrateMemorySettings, migrateArtifactInputs, migrateContextSnapshots, migrateAgentState, migrateAgentPauses,
  migrateAgentGroupContext, migrateScheduleCapabilityResult, migrateGroupResultDeliveries, migrateAutomationConversations,
  migrateBinaryArtifacts, migrateBotProfiles, migrateApplicationCredentials, migrateServicePrincipals,
  migrateStorageBindings, migrateWorkspaces, migrateConversationHistory, migrateBotSessions, migrateMessageQuotes,
  migrateAutomationRetries, migrateActionInbox, migrateDesktopWait, migrateComputerReservation, migrateWebhookAuthentication,
  migrateDesktopRevision, migrateAgentToolBindings, migrateAgentMemoryReferences, migrateRunAttemptExecutions,
  migrateConversationCreationRequests, migrateConnectorRevocationReceipts, migrateConnectorTriggerDisableReceipts,
  migrateUndispatchedRunLeases, migrateAgentPauseReceipts, migrateArtifactDigests, migrateAutomationHistoryIndexes,
  migrateConversationPreviewIndex, migrateBotCreationRequests, migrateScheduleCreationRequests, migrateWebhookCreationRequests,
  migrateConnectorTriggerCreationRequests, migrateComputerHandbackReceipts, migrateWebhookRotationRequests,
  migrateConnectorTriggerRebinding, migrateArtifactUploads, migrateMemoryCapture, migrateBotModels, migrateToolResultImages, migrateRunSteering, migrateModelUsage,
  migrateOneTimeFollowUps, migrateGroupRoutes, migrateGroupTeamTasks, migrateTaskIntermediates, migrateStepTiming,
  migrateExecutionEvents, migrateHostExecutions, migrateHostToolWaits, migrateSubmittedHostTools, migrateToolMemoryReferences, migrateSubagents, migrateMemoryIndex } from "./database.js";
import { uploadMediaType } from "./artifact-media.js";
import { maxRollingSummarySources, type ArtifactStore, type CapturedMemoryChange, type ContextSummary, type GroupTeamPlanner } from "@hyperbot/core";
import type { RuntimeStorePolicies } from "./runtime-store.js";
import { disabledRunCode, FeatureSwitches } from "./features.js";
import { agentHostReplySchemas, isWorkerMessage, type AgentHostRequest } from "@hyperbot/agent-core";
import { AgentStateConflict, InvalidAgentState } from "./agent-state.js";
import { ConnectionStore } from "./connections.js";
import { eligibleStatements } from "./memory-eligibility.js";
import { SqliteMemories, backfillMemories } from "@hyperbot/memory-sqlite";
import { ConnectorTriggerStore } from "./connector-triggers.js";
import type { VerifiedTriggerEvent } from "@hyperbot/core";
import { conversationMessage, GroupStore } from "./groups.js";
import { sqliteStateFactories, type StateFactories } from "./state-plugins.js";
import { NativeGroupPublisher, ResultDeliveries } from "./result-deliveries.js";
import { WebhookStore, webhookInput, type WebhookRecord } from "./webhooks.js";
import { ScheduleStore, nextScheduledAt, validWallClock, type ScheduleRecord } from "./schedules.js";
import { ToolStore, type PreparedCall, type SavedArtifact, type ToolPause } from "./tool-store.js";
import { openForSteering, RunSteeringStore } from "./run-steering.js";
import { ModelUsageStore } from "./model-usage.js";
import { WorkspaceStore } from "./workspaces.js";
import { isTerminal, type ActionInboxEvent, type ActionRequest, type ActionResolution, type Artifact, type ArtifactReference, type AutomationLatestResult, type AutomationSource,
  type AutomationDelivery, type Bot, type BotEdit, type ContextSource, type ContextStrategy, type Conversation, type ConversationPage, type ConversationRunSnapshot,
  type BotModel, type Delegation, type ExecutionEvent, type ExecutionRequest, type HostExecution, type HostExecutionRequest,
  type HostToolResolution, type HostToolWait,
  type GroupChatPage, type GroupDispatch, type GroupMessage, type GroupRunContext, type MemberKind, type MessageDispatch, type MemoryEdit, type MemorySettings, type MemorySource, type MemoryVisibility,
  type ResultDelivery, type Run, type RunContext, type RunEvent, type RunEventFilter, type RunPage, type RunQuery,
  type ModelCallPurpose, type RunFailureStage, type RunOutputChange, type UsageDimension, type RunState, type RunSummary,
  type Schedule, type ScheduleOccurrence, type ToolDefinition, type Turn, type WebhookReceipt, type WorkerToolCall } from "@hyperbot/contracts";
import { conversationScheduleTool, materializeContext, type ApplicationSubject, type MemoryStore, type ResultPublisher,
  type ToolContext, type ToolScope } from "@hyperbot/core";
import { failureStage, runTrace, type DiagnosticActivity, type DiagnosticObserver } from "./run-diagnostics.js";

export type ContextSnapshot = Omit<RunContext, "runId" | "attempt" | "createdAt" | "modelHistory">;

function publicRunEvent({ id, type, runId, state, at, referenceId, payload }: RunEventRow): RunEvent {
  if (type === "action.required" || type === "action.resolved" || type === "action.expired") {
    return { id, runId, at, type, actionId: referenceId };
  }
  if (type === "artifact.published") return { id, runId, at, type, artifactId: referenceId };
  if (type === "run.output_changed") return { id, runId, at, type, change: JSON.parse(payload!) as RunOutputChange };
  if (type === "run.delivery_changed") {
    const delivery = JSON.parse(payload!) as Pick<ResultDelivery, "id" | "artifactId" | "status">;
    return { id, runId, at, type, delivery };
  }
  const details = payload ? JSON.parse(payload) as { attempt?: number; error?: string; failureStage?: RunFailureStage } : undefined;
  return { id, runId, at, type, state, ...(details?.attempt ? { attempt: details.attempt } : {}),
    ...(details?.error ? { error: details.error, failureStage: details.failureStage ?? failureStage(details.error) } : {}) };
}

const pendingUserAction = `EXISTS (SELECT 1 FROM tool_pauses p JOIN tool_calls c
  ON c.run_id = p.run_id AND c.continuation = p.continuation WHERE p.run_id = runs.id AND c.status = 'pending')`;
const pendingSpecialist = `EXISTS (SELECT 1 FROM subagent_tasks s WHERE s.root_id = runs.id
  AND s.attempt = runs.execution_attempt AND s.wait_call IS NOT NULL)`;
const pendingHostWait = "w.run_id = runs.id AND w.attempt = runs.execution_attempt AND w.resolution_hash IS NULL AND w.cancelled = 0";
const hasHandoffChild = "EXISTS (SELECT 1 FROM runs child WHERE child.parent_run_id = runs.id)";
const isLeased = "EXISTS (SELECT 1 FROM run_leases lease WHERE lease.run_id = runs.id)";
const automationFeature = { schedule: "schedules", webhook: "webhooks", composio: "connector-triggers" } as const;
type RunEventRow = { id: number; type: RunEvent["type"]; runId: string; state: RunState; at: string;
  referenceId: string; payload: string | null };
const eventColumns = `events.id AS id, kind AS type, run_id AS runId, events.state AS state, events.at AS at,
  reference_id AS referenceId, payload`;
const eventPageSize = 100;
const computerHandbackReceiptMs = 5 * 60_000;

export type ComputerHandbackAction = { action: ActionRequest; userId: string; text: string; image?: string };

const projectedState = `CASE WHEN state = 'interrupted' AND error = 'cancelled' THEN 'cancelled'
  WHEN state = 'running' AND ${pendingSpecialist} THEN 'waiting_child'
  WHEN state = 'queued' AND ${awaitingTeam} THEN 'waiting_child'
  WHEN state = 'running' AND ${pendingUserAction} THEN 'waiting_user'
  WHEN state = 'running' AND EXISTS (SELECT 1 FROM host_tool_waits w WHERE ${pendingHostWait} AND w.kind = 'approval') THEN 'waiting_user'
  WHEN state = 'running' AND EXISTS (SELECT 1 FROM host_tool_waits w WHERE ${pendingHostWait} AND w.kind = 'child') THEN 'waiting_child'
  WHEN state = 'running' AND EXISTS (SELECT 1 FROM tool_pauses p WHERE p.run_id = runs.id AND p.desktop_retry_at IS NOT NULL)
  THEN 'waiting_computer'
  WHEN state = 'running' AND ${hasHandoffChild}
  THEN 'waiting_child' ELSE state END`;
const childRunId = "(SELECT id FROM runs child WHERE child.parent_run_id = runs.id)";
const runColumns = `id, bot_id AS botId, CASE WHEN group_id IS NULL THEN conversation_id END AS conversationId, group_id AS groupId,
  parent_run_id AS parentRunId, ${childRunId} AS childRunId,
  trigger_source AS triggerSource, trigger_name AS triggerName, bot_profile_version AS botProfileVersion,
  input, ${projectedState} AS state, execution_attempt AS attempt,
  output, error, output_preview AS outputPreview, output_revision AS outputRevision`;
const visibleRunFilter = `(NOT EXISTS (SELECT 1 FROM host_executions WHERE run_id = runs.id)
  OR (${subjectManages("runs.owner_id")} AND runs.application_id IS ?)) AND (
  (? AND group_id IS NULL AND (
    EXISTS (SELECT 1 FROM bots WHERE id = runs.bot_id AND owner_id = runs.owner_id AND ${subjectManages("bots.owner_id")})
    OR (runs.application_id = ? AND ${subjectManages("runs.owner_id")} AND EXISTS (
      SELECT 1 FROM bot_shares WHERE bot_id = runs.bot_id AND application_id = runs.application_id
        AND user_id = runs.owner_id AND revoked_at IS NULL))
  ))
  OR (? AND group_id IS NOT NULL AND EXISTS (SELECT 1 FROM conversation_members
    WHERE conversation_id = runs.group_id AND kind = 'user' AND member_id = ? AND left_at IS NULL))
)`;
const visibleRunFeed = `${visibleRunFilter}
  AND (? OR runs.group_id IS NULL) AND (events.kind <> 'run.delivery_changed' OR runs.owner_id = ?)`;
type ReplyDeliveryStatus = ResultDelivery["status"];
// After a handoff, the receiving Bot owns publication of the final reply.
const automationReplyStatus = `(SELECT CASE WHEN result.message_id IS NULL THEN 'pending' ELSE 'published' END
  FROM group_result_deliveries result WHERE result.run_id = COALESCE(${childRunId}, runs.id)
    AND result.artifact_id IS NULL)`;
const automationHistory = {
  schedule: { table: "schedule_occurrences", rule: "schedule_id", time: "scheduled_at" },
  webhook: { table: "webhook_deliveries", rule: "webhook_id", time: "at" },
  composio: { table: "connector_trigger_deliveries", rule: "trigger_id", time: "accepted_at" },
} as const;

const summaryColumns = `${runColumns}, owner_id AS ownerId, ${subjectManages("runs.owner_id")} AS canManage,
  (SELECT name FROM bots WHERE id = runs.bot_id) AS botName,
  (SELECT name FROM conversations WHERE id = runs.group_id) AS groupName,
  (SELECT at FROM events WHERE run_id = runs.id ORDER BY id LIMIT 1) AS createdAt`;
type SummaryRow = Run & Omit<RunSummary, "run" | "canManage" | "delegated"> & { canManage: number; ownerId: string };
export type ClaimedRun = Run & { leaseId: string; workerId?: string; resumingComputerWait?: true };
export type NativeAgentSnapshot = { request: ExecutionRequest; toolBindings: Readonly<Record<string, string>>; memoryIds?: readonly string[] };
type ContinuationCompatibility = boolean | "steering_unavailable" | "run_hooks_changed" | "memory_context_unavailable" | "input_artifact_context_unavailable" | "computer_backend_changed";
type PersistedHostWait = Omit<HostToolWait, "expiresAt" | "requiresClaim"> & { runId: string; attempt: number; expiresAt: number;
  resolutionHash: string | null; cancelled: number; requiresClaim: number };
type HostWaitIntent = { timeoutMs: number } & ({ kind: "approval" | "job" | "invocation"; reference: string }
  | { kind: "child"; request: HostExecutionRequest });
const hostWaitColumns = `w.call_id AS callId, w.run_id AS runId, w.attempt, w.kind, w.reference, w.expires_at AS expiresAt,
  w.resolution_hash AS resolutionHash, w.cancelled,
  EXISTS (SELECT 1 FROM host_tool_claims c WHERE c.call_id = w.call_id) AS requiresClaim`;

function visibility({ scopes, userId, appId }: Principal): [string, string, string | null, number, string, string, string | null, string, string, number, string] {
  return [userId, userId, appId, Number(scopes.includes("bots")), userId, userId, appId, userId, userId, Number(scopes.includes("groups")), userId];
}

function runSummary({ botName, groupName, createdAt, canManage, ownerId, ...run }: SummaryRow, userId: string): RunSummary {
  return { run, botName, groupName, createdAt, canManage: canManage === 1,
    ...(canManage && ownerId !== userId ? { delegated: true } : {}) };
}

function agentGroupMessage({ authorSubjectKind, authorName, replyTo: _quote, routing: _routing, ...message }: GroupMessage):
  Omit<GroupMessage, "authorSubjectKind" | "replyTo"> {
  return { ...message, authorName: authorSubjectKind === "service" ? Array.from(`[Service] ${authorName}`).slice(0, 100).join("") : authorName };
}
const executionColumns = `owner_id AS ownerId, application_id AS appId, origin_message_id AS originMessageId,
  origin_connection_id AS originConnectionId,
  handoff_bot_id AS handoffBotId, handoff_text AS handoffText, handoff_instruction AS handoffInstruction,
  desktop_input_started AS desktopInputStarted`;
type RunRecord = Run & {
  ownerId: string; appId: string | null; originMessageId: string | null; originConnectionId: string | null;
  handoffBotId: string | null; handoffText: string | null; handoffInstruction: string | null;
  desktopInputStarted: 0 | 1;
};
type MessageReferenceError = "artifact_not_found" | "quoted_message_not_found";
export type MemoryCaptureJob = { runId: string; lease: string; attempts: number };
type GroupSubmission =
  | { dispatch: GroupDispatch; created: boolean }
  | { error: "idempotency_conflict" | "bot_not_in_group" | MessageReferenceError | "group_routing_unavailable" | "handoff_policy_denied" };
type AutomationTarget = Pick<ScheduleRecord, "userId" | "appId" | "botId" | "conversationId" | "groupId" | "handoffBotId" | "name">;
type AutomationRoute = Partial<Pick<AutomationTarget, "conversationId" | "groupId" | "handoffBotId">>;

type BotRow = Omit<Bot, "profileVersion" | "hasAvatar"> & { profileVersion: number; hasAvatar: number };
type StoredBotEdit = Omit<BotEdit, "avatar" | "modelId"> & { avatar?: Uint8Array | null; model?: BotModel | null };
const botColumns = "id, name, instructions, profile_version AS profileVersion, avatar IS NOT NULL AS hasAvatar, json_extract(model, '$.id') AS modelId";

function botView({ hasAvatar, modelId, ...bot }: BotRow): Bot {
  return { ...bot, hasAvatar: hasAvatar === 1, ...(modelId ? { modelId } : {}) };
}

function artifactReference({ id, name, size, mediaType }: Artifact): ArtifactReference {
  return { id, name, size, mediaType };
}

export class Store implements MemoryStore {
  private diagnosticObserver?: DiagnosticObserver;
  private memoryCaptureImplementation?: string;
  private readonly db: Sqlite;
  private readonly memories: SqliteMemories;
  private readonly steering: RunSteeringStore;
  private readonly modelUsage: ModelUsageStore;
  private readonly agentState: ReturnType<StateFactories["agentSession"]>;
  private readonly deliveries: ResultDeliveries;
  readonly access: AccessStore;
  readonly workspaces: WorkspaceStore;
  readonly conversations: ReturnType<StateFactories["conversation"]>;
  readonly groups: GroupStore;
  private readonly groupTeam: GroupTeamStore;
  readonly webhooks: WebhookStore;
  readonly schedules: ScheduleStore;
  readonly tools: ToolStore;
  readonly actions: ReturnType<StateFactories["approvals"]>;
  readonly connections: ConnectionStore;
  readonly connectorTriggers: ConnectorTriggerStore;

  constructor(path: string, readonly features = new FeatureSwitches(), publisher: ResultPublisher = new NativeGroupPublisher(),
              private policies: RuntimeStorePolicies = {}, factories = sqliteStateFactories) {
    this.db = new Sqlite(path, undefined, policies.eventTransport);
    try {
      this.deliveries = new ResultDeliveries(this.db, publisher);
      this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
      const version = this.db.get<{ user_version: number }>("PRAGMA user_version")?.user_version;
      const migrations = [migrateV1, migrateGroups, migrateWebhooks, migrateSchedules, migrateTools, migrateConnections,
        migrateConnectorTriggers, migrateComputers, migrateExecutionLeases, migrateWorkerBinding, migrateRunOutput, migrateMemorySettings,
        migrateArtifactInputs, migrateContextSnapshots, migrateAgentState, migrateAgentPauses, migrateAgentGroupContext,
        migrateScheduleCapabilityResult, migrateGroupResultDeliveries, migrateAutomationConversations, migrateBinaryArtifacts, migrateBotProfiles,
        migrateApplicationCredentials, migrateServicePrincipals, migrateStorageBindings, migrateWorkspaces, migrateConversationHistory,
        migrateBotSessions, migrateMessageQuotes, migrateAutomationRetries, migrateActionInbox, migrateDesktopWait, migrateComputerReservation,
        migrateWebhookAuthentication, migrateDesktopRevision, migrateAgentToolBindings, migrateAgentMemoryReferences, migrateRunAttemptExecutions,
        migrateConversationCreationRequests, migrateConnectorRevocationReceipts, migrateConnectorTriggerDisableReceipts,
        migrateUndispatchedRunLeases, migrateAgentPauseReceipts, migrateArtifactDigests, migrateAutomationHistoryIndexes,
        migrateConversationPreviewIndex, migrateBotCreationRequests, migrateScheduleCreationRequests, migrateWebhookCreationRequests,
        migrateConnectorTriggerCreationRequests, migrateComputerHandbackReceipts, migrateWebhookRotationRequests,
        migrateConnectorTriggerRebinding, migrateArtifactUploads, migrateMemoryCapture, migrateBotModels, migrateToolResultImages, migrateRunSteering,
        migrateModelUsage, migrateOneTimeFollowUps, migrateGroupRoutes, migrateGroupTeamTasks, migrateTaskIntermediates, migrateStepTiming,
        migrateExecutionEvents, migrateHostExecutions, migrateHostToolWaits, migrateSubmittedHostTools, migrateToolMemoryReferences, migrateSubagents, migrateMemoryIndex];
      if (version === undefined || version < 0 || version > migrations.length) throw new Error("Unsupported Hyperbot database version");
      for (const migrate of migrations.slice(version)) migrate(this.db);
      backfillMemories(this.db);
      this.memories = new SqliteMemories(this.db);
      this.agentState = factories.agentSession(this.db);
      this.steering = new RunSteeringStore(this.db);
      this.modelUsage = new ModelUsageStore(this.db, policies.usagePolicy);
      this.access = new AccessStore(this.db, policies.authorization);
      this.workspaces = new WorkspaceStore(this.db, this.access);
      this.conversations = factories.conversation(this.db);
      this.groups = new GroupStore(this.db, this.conversations);
      this.groupTeam = new GroupTeamStore(this.db);
      this.webhooks = new WebhookStore(this.db);
      this.schedules = new ScheduleStore(this.db);
      this.tools = new ToolStore(this.db);
      this.actions = factories.approvals(this.db);
      this.connections = new ConnectionStore(this.db);
      this.connectorTriggers = new ConnectorTriggerStore(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get eventUpdates() { return this.db.eventUpdates; }

  createBot(name: string, instructions: string, ownerId = localOwnerId, avatar: Uint8Array | null = null,
            enabledTools: readonly string[] = []): Bot {
    return this.db.transaction(() => this.insertBot(name, instructions, ownerId, avatar, enabledTools));
  }

  createBotOnce(name: string, instructions: string, principal: Principal, avatar: Uint8Array | null,
                enabledTools: readonly string[], key: string, toolsAvailable: boolean) {
    const scope = principal.appId ?? "";
    const requestHash = createHash("sha256").update(JSON.stringify([name, instructions,
      avatar && Buffer.from(avatar).toString("base64"), [...new Set(enabledTools)].sort()])).digest("hex");
    return this.db.transaction(() => {
      const receipt = this.db.get<{ botId: string; requestHash: string }>(`
        SELECT bot_id AS botId, request_hash AS requestHash FROM bot_creation_requests
        WHERE owner_id = ? AND application_scope = ? AND request_key = ?
      `, principal.userId, scope, key);
      if (receipt) return receipt.requestHash === requestHash ? { bot: this.getBot(receipt.botId)!, created: false } : "conflict";
      if (!toolsAvailable) return "invalid_bot_tools";
      const bot = this.insertBot(name, instructions, principal.userId, avatar, enabledTools);
      this.db.prepare(`INSERT INTO bot_creation_requests (owner_id, application_scope, request_key, request_hash, bot_id)
        VALUES (?, ?, ?, ?, ?)`).run(principal.userId, scope, key, requestHash, bot.id);
      return { bot, created: true };
    });
  }

  private insertBot(name: string, instructions: string, ownerId: string, avatar: Uint8Array | null, enabledTools: readonly string[]): Bot {
    const id = randomUUID();
    this.db.prepare("INSERT INTO bots (id, name, instructions, owner_id, avatar) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, instructions, ownerId, avatar);
    this.saveBotRevision(id);
    this.db.prepare("INSERT INTO bot_computers (id, bot_id) VALUES (?, ?)").run(randomUUID(), id);
    for (const tool of enabledTools) this.tools.setEnabled(id, tool, true);
    return this.getBot(id)!;
  }

  updateBot(id: string, ownerId: string, edit: StoredBotEdit): Bot | "conflict" | undefined {
    return this.db.transaction(() => {
      const current = this.db.get<BotRow>(`SELECT ${botColumns} FROM bots WHERE id = ? AND owner_id = ?`, id, ownerId);
      if (!current) return undefined;
      if (edit.expectedVersion !== undefined && edit.expectedVersion !== current.profileVersion) return "conflict";
      this.db.prepare(`UPDATE bots SET name = ?, instructions = ?, avatar = CASE WHEN ? THEN ? ELSE avatar END,
        model = CASE WHEN ? THEN ? ELSE model END,
        profile_version = profile_version + 1 WHERE id = ?`)
        .run(edit.name ?? current.name, edit.instructions ?? current.instructions, Number(edit.avatar !== undefined), edit.avatar ?? null,
          Number(edit.model !== undefined), edit.model ? JSON.stringify(edit.model) : null, id);
      this.saveBotRevision(id);
      return this.getBot(id)!;
    });
  }

  private saveBotRevision(id: string): void {
    this.db.prepare(`INSERT INTO bot_profile_revisions (bot_id, version, name, instructions, model)
      SELECT id, profile_version, name, instructions, model FROM bots WHERE id = ?`).run(id);
  }

  computer(botId: string): { id: string; botId: string } | undefined {
    return this.db.get("SELECT id, bot_id AS botId FROM bot_computers WHERE bot_id = ?", botId);
  }

  allComputers(): { id: string; botId: string; reservedRunId: string | null }[] {
    return this.db.all("SELECT id, bot_id AS botId, reserved_run_id AS reservedRunId FROM bot_computers");
  }

  reserveComputer(id: string, runId: string): boolean {
    return this.db.prepare(`UPDATE bot_computers SET reserved_run_id = ? WHERE id = ? AND reserved_run_id IS NULL
      AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND bot_id = bot_computers.bot_id)`).run(runId, id, runId).changes === 1;
  }

  clearComputerReservation(id: string, runId: string): void {
    this.db.prepare("UPDATE bot_computers SET reserved_run_id = NULL WHERE id = ? AND reserved_run_id = ?").run(id, runId);
  }

  desktopRevision(id: string): string | undefined {
    return this.db.get<{ revision: string | null }>("SELECT desktop_revision AS revision FROM runs WHERE id = ?", id)?.revision ?? undefined;
  }

  bindDesktopRevision(id: string, revision: string): boolean {
    const current = this.desktopRevision(id);
    if (current !== undefined) return current === revision;
    return this.db.prepare("UPDATE runs SET desktop_revision = ? WHERE id = ? AND desktop_revision IS NULL AND state IN ('queued', 'running')")
      .run(revision, id).changes === 1;
  }

  hasDesktopToolHistory(id: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls WHERE run_id = ? AND name GLOB 'computer_*' AND effect IS NOT NULL
      AND attempt = (SELECT execution_attempt FROM runs WHERE id = tool_calls.run_id)`, id);
  }

  interruptChangedDesktopRuns(revision: string): void {
    this.db.transaction(() => {
      const runs = this.db.all<RunRecord>(`SELECT ${runColumns}, ${executionColumns} FROM runs
        WHERE state = 'running' AND desktop_revision <> ? AND NOT ${isLeased} AND NOT ${hasHandoffChild}
          AND EXISTS (SELECT 1 FROM tool_pauses WHERE run_id = runs.id)`, revision);
      for (const run of runs) {
        const code = this.tools.hasExecutingCalls(run.id) ? "tool_outcome_unknown" : "computer_backend_changed";
        this.settle(run, "interrupted", null, code, false, "tool");
      }
    });
  }

  getBot(id: string): Bot | undefined {
    const row = this.db.get<BotRow>(`SELECT ${botColumns} FROM bots WHERE id = ?`, id);
    return row && botView(row);
  }

  ownsBot(id: string, ownerId: string): boolean {
    return !!this.db.get("SELECT 1 FROM bots WHERE id = ? AND owner_id = ?", id, ownerId);
  }

  canUseBot(id: string, subject: ApplicationSubject): boolean {
    return this.access.canUse(subject, "bots") && this.hasBotGrant(id, subject);
  }

  private hasBotGrant(id: string, { userId, appId }: ApplicationSubject): boolean {
    return this.ownsBot(id, userId) || (appId !== null && this.workspaces.canUseSharedBot(id, appId, userId));
  }

  visibleBot(id: string, principal: Principal): Bot | undefined {
    if (!principal.scopes.includes("bots") || !this.canUseBot(id, principal)) return undefined;
    const bot = this.getBot(id);
    return bot && (this.ownsBot(id, principal.userId) ? bot : { ...bot, instructions: "", shared: true });
  }

  canOperateBot(id: string, subjectId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM bots WHERE id = ? AND ${subjectManages("bots.owner_id")}`, id, subjectId, subjectId);
  }

  operatorRevision(resource: "bots" | "runs", id: string, userId: string): number | undefined {
    return this.db.get<{ revision: number }>(`SELECT u.operator_revision AS revision
      FROM ${resource} r JOIN users u ON u.id = r.owner_id
      WHERE r.id = ? AND u.principal_kind = 'service' AND u.operator_id = ?`, id, userId)?.revision;
  }

  listBots(ownerId: string): Bot[] {
    return this.db.all<BotRow>(`SELECT ${botColumns} FROM bots WHERE owner_id = ? ORDER BY rowid`, ownerId).map(botView);
  }

  visibleBots({ userId, appId }: Principal): Bot[] {
    const owned = this.listBots(userId);
    if (!appId) return owned;
    const shared = this.db.all<BotRow>(`SELECT ${botColumns} FROM bots WHERE owner_id <> ? AND EXISTS (
      SELECT 1 FROM bot_shares WHERE bot_id = bots.id AND application_id = ? AND user_id = ? AND revoked_at IS NULL
    ) ORDER BY rowid`, userId, appId, userId);
    return [...owned, ...shared.map((row): Bot => ({ ...botView(row), instructions: "", shared: true }))];
  }

  botAvatar(id: string): Uint8Array | undefined {
    return this.db.get<{ avatar: Uint8Array }>("SELECT avatar FROM bots WHERE id = ? AND avatar IS NOT NULL", id)?.avatar;
  }

  runBot(runId: string): ExecutionRequest["bot"] | undefined {
    return this.db.get(`SELECT b.bot_id AS id, b.name, b.instructions FROM runs r JOIN bot_profile_revisions b
      ON b.bot_id = r.bot_id AND b.version = r.bot_profile_version WHERE r.id = ?`, runId);
  }

  runModel(runId: string): BotModel | undefined {
    const row = this.db.get<{ model: string | null }>(`SELECT COALESCE(r.model, b.model) AS model FROM runs r
      JOIN bot_profile_revisions b ON b.bot_id = r.bot_id AND b.version = r.bot_profile_version WHERE r.id = ?`, runId);
    return row?.model ? JSON.parse(row.model) as BotModel : undefined;
  }

  bindRunModel(run: ClaimedRun, model: BotModel): boolean {
    return this.db.prepare(`UPDATE runs SET model = COALESCE(model, ?) WHERE id = ? AND state = 'running'
      AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = runs.id AND id = ?)`)
      .run(JSON.stringify(model), run.id, run.leaseId).changes === 1;
  }

  createConversation(botId: string, ownerId: string, applicationId: string | null = null, key?: string, reuseExisting = false): Conversation {
    return this.conversations.createPrivate(botId, ownerId, applicationId, key, reuseExisting);
  }

  getConversation(id: string, ownerId: string, applicationId: string | null = null): Conversation | undefined {
    return this.conversations.getPrivate(id, ownerId, applicationId);
  }

  listConversations(botId: string, ownerId: string, applicationId: string | null = null): Conversation[] {
    return this.conversations.listPrivate(botId, ownerId, applicationId);
  }

  getRun(id: string): Run | undefined {
    return this.db.get(`SELECT ${runColumns} FROM runs WHERE id = ?`, id);
  }

  listRuns(conversationId: string): Run[] {
    return this.db.all(`SELECT ${runColumns} FROM runs WHERE conversation_id = ? ORDER BY rowid`, conversationId);
  }

  conversationRunSnapshot(conversationId: string): ConversationRunSnapshot {
    // Capture the watermark before reading runs so concurrent commits remain eligible for replay.
    const { eventCursor } = this.db.get<{ eventCursor: number }>(`
      SELECT COALESCE(MAX((SELECT MAX(id) FROM events WHERE run_id = runs.id)), 0) AS eventCursor
      FROM runs WHERE conversation_id = ?
    `, conversationId)!;
    return { runs: this.listRuns(conversationId), eventCursor };
  }

  groupChatPage(groupId: string, before?: string, principal?: Principal): GroupChatPage | undefined {
    const page = this.groups.chatPage(groupId, before);
    if (!page) return undefined;
    const runs = this.messageRuns(groupId, page.messages.map(({ id }) => id));
    if (!principal) return { ...page, runs };
    const pendingDeliveries = this.access.canUse(principal, "groups") && this.groups.hasMember(groupId, "user", principal.userId)
      ? this.deliveries.pendingInGroup(groupId, principal.userId, runs.map(({ run }) => run.id)) : [];
    return { ...page, runs, pendingDeliveries };
  }

  groupRunContext(groupId: string, runId: string, principal: Principal): GroupRunContext | undefined {
    const run = this.visibleRun(runId, principal);
    if (!run || run.groupId !== groupId) return undefined;
    const message = this.messageForRun(groupId, run.id);
    const source = message && this.groups.message(groupId, message.id);
    if (!source) return undefined;
    const reply = this.groups.replyForRun(groupId, run.childRunId ?? run.id);
    return { source, ...(reply ? { reply } : {}), runs: this.messageRuns(groupId, [source.id]).map(({ run: related }) => related) };
  }

  conversationChatPage(conversationId: string, before?: string): ConversationPage | undefined {
    const page = this.conversations.page(conversationId, before);
    if (!page) return undefined;
    return { ...page, runs: this.messageRuns(conversationId, page.messages.map(({ id }) => id)) };
  }

  messageForRun(conversationId: string, runId: string) {
    const source = this.db.get<{ id: string }>("SELECT origin_message_id AS id FROM runs WHERE id = ? AND conversation_id = ?", runId, conversationId);
    return source && this.conversations.message(conversationId, source.id);
  }

  private messageRuns(conversationId: string, ids: string[]) {
    const linked = ids.length ? this.db.all<Run & { sourceMessageId: string }>(`
      SELECT ${runColumns}, origin_message_id AS sourceMessageId FROM runs
      WHERE conversation_id = ? AND origin_message_id IN (${ids.map(() => "?").join(", ")}) ORDER BY rowid
    `, conversationId, ...ids) : [];
    return linked.map(({ sourceMessageId, ...run }) => ({ sourceMessageId, run: this.withTeamProgress(run) }));
  }

  private withTeamProgress(run: Run): Run {
    const teamProgress = run.groupId ? this.groupTeam.progress(run.id) : undefined;
    return teamProgress ? { ...run, teamProgress } : run;
  }

  visibleRun(id: string, principal: Principal): Run | undefined {
    const run = this.db.get<Run>(`SELECT ${runColumns} FROM runs WHERE id = ? AND ${visibleRunFilter}`, id, ...visibility(principal));
    return run && this.withTeamProgress(run);
  }

  visibleRunSummary(id: string, principal: Principal): RunSummary | undefined {
    const row = this.db.get<SummaryRow>(`
      SELECT ${summaryColumns} FROM runs WHERE id = ? AND ${visibleRunFilter}
    `, principal.userId, principal.userId, id, ...visibility(principal));
    if (!row) return undefined;
    return this.summarizeRun(row, principal);
  }

  visibleRuns(principal: Principal, { before, state, limit = 40, includeEventCursor }: RunQuery): RunPage | undefined {
    const allowed = visibility(principal);
    const cursor = before ? this.db.get<{ cursor: number }>(`
      SELECT rowid AS cursor FROM runs WHERE id = ? AND ${visibleRunFilter}
    `, before, ...allowed) : undefined;
    if (before && !cursor) return undefined;
    // Read the watermark first so a commit concurrent with the snapshot is still eligible for replay.
    const eventCursor = includeEventCursor ? this.db.get<{ id: number }>(`
      SELECT events.id FROM events JOIN runs ON runs.id = events.run_id WHERE ${visibleRunFeed} ORDER BY events.id DESC LIMIT 1
    `, ...this.runFeedVisibility(principal))?.id ?? 0 : undefined;
    const rows = this.db.all<SummaryRow>(`
      SELECT ${summaryColumns} FROM runs WHERE ${visibleRunFilter}
      AND (? IS NULL OR rowid < ?) AND (? IS NULL OR ${projectedState} = ?)
      ORDER BY rowid DESC LIMIT ?
    `, principal.userId, principal.userId, ...allowed, cursor?.cursor ?? null, cursor?.cursor ?? null, state ?? null, state ?? null, limit + 1);
    const items = rows.slice(0, limit).map((row) => this.summarizeRun(row, principal));
    return { items, before: rows.length > limit ? items.at(-1)!.run.id : null,
      ...(eventCursor !== undefined ? { eventCursor } : {}) };
  }

  private summarizeRun(row: SummaryRow, principal: Principal): RunSummary {
    const summary = runSummary(row, principal.userId);
    if (row.ownerId === principal.userId && row.conversationId && !row.groupId) {
      const tasks = this.subagents(row);
      if (tasks.length) summary.subagents = tasks;
    }
    const stage = this.latestFailureStage(row.id, row.state, row.error);
    return { ...summary, ...(stage ? { failureStage: stage } : {}),
      ...(row.parentRunId ? { canRetryHandoff: this.mayRetryHandoff(row, principal) } : {}),
      ...(this.mayRetryAutomation(summary.run, principal) ? { canRetryAutomation: true } : {}) };
  }

  private latestFailureStage(id: string, state: RunState, error: string | null): RunFailureStage | undefined {
    if (!error || (state !== "failed" && state !== "interrupted")) return undefined;
    const last = this.db.get<{ stage: RunFailureStage | null }>(`
      SELECT json_extract(payload, '$.failureStage') AS stage
      FROM events WHERE run_id = ? AND state = ? ORDER BY id DESC LIMIT 1
    `, id, state);
    return last?.stage ?? failureStage(error);
  }

  enqueue(botId: string, conversationId: string | null, input: string, key: string, principal = localAdmin,
          { messageScoped = false, artifactIds = [], replyToMessageId }:
          { messageScoped?: boolean; artifactIds?: string[]; replyToMessageId?: string } = {}) {
    return this.db.transaction(() => {
      const namespace = this.ownsBot(botId, principal.userId) ? [principal.userId] : [principal.userId, principal.appId];
      const legacyKey = String.fromCharCode(1) + JSON.stringify([...namespace, key]);
      const messageKey = conversationId ? String.fromCharCode(2) + JSON.stringify([...namespace, conversationId, key]) : legacyKey;
      const scopedKey = messageScoped ? messageKey : legacyKey;
      const alternate = messageScoped ? legacyKey : messageKey;
      // The original run API keeps its key namespace and can replay a message from the same conversation.
      const existing = this.db.get<Run>(`
        SELECT ${runColumns} FROM runs WHERE request_key = ?
        OR (request_key = ? AND conversation_id IS ?)
        OR (request_key = ? AND (? OR conversation_id IS ?) AND owner_id = 'local-owner' AND application_id IS NULL AND group_id IS NULL)
        ORDER BY CASE WHEN request_key = ? THEN 0 ELSE 1 END LIMIT 1
      `, scopedKey, alternate, conversationId, principal.userId === localOwnerId ? key : null,
      Number(!messageScoped), conversationId, scopedKey);
      if (existing) {
        if (existing.botId !== botId || existing.conversationId !== conversationId || existing.input !== input) return undefined;
        const message = conversationId ? this.messageForRun(conversationId, existing.id) : undefined;
        const savedFiles = message ? message.artifacts ?? [] : this.tools.inputArtifacts(existing.id);
        if (message?.replyTo?.messageId !== replyToMessageId
          || JSON.stringify(savedFiles.map(({ id }) => id)) !== JSON.stringify(artifactIds)) return undefined;
        return { run: existing, created: false };
      }
      const artifacts = artifactIds.map((id) => this.tools.artifact(id)).filter((file): file is Artifact =>
        !!file && this.canReferencePrivateArtifact(file, principal));
      if (artifacts.length !== artifactIds.length) return "artifact_not_found" as const;
      if (replyToMessageId && (!conversationId || !this.conversations.message(conversationId, replyToMessageId))) {
        return "quoted_message_not_found" as const;
      }
      const previous = !artifactIds.length && conversationId
        ? replyToMessageId ? this.conversations.message(conversationId, replyToMessageId) : this.conversations.lastMessage(conversationId)
        : undefined;
      const recentIds = previous?.authorKind === "bot" && previous.authorId === botId
        ? (previous.artifacts ?? []).slice(0, 8).flatMap(({ id }) => {
          const file = this.tools.artifact(id);
          return file && file.runId === previous.runId && this.canReferencePrivateArtifact(file, principal) ? [id] : [];
        })
        : [];
      return { run: this.insertRun({ botId, conversationId, input, key: scopedKey, messageKey: key,
        artifactIds: artifactIds.length ? artifactIds : recentIds,
        attachments: artifacts.map(artifactReference), replyToMessageId, principal }), created: true };
    });
  }

  private hostProfile({ userId, appId }: ApplicationSubject) {
    return this.policies.hostExecutions?.find((profile) => profile.userId === userId && profile.appId === appId);
  }

  canSubmitHostExecution(principal: Principal): boolean {
    const profile = this.hostProfile(principal);
    return !!profile && principal.scopes.includes("bots") && this.access.canUsePrincipal(principal, "bots")
      && this.hasBotGrant(profile.botId, principal);
  }

  enqueueHostExecution(request: HostExecutionRequest, principal: Principal) {
    return this.db.transaction(() => this.writeHostExecution(request, principal));
  }

  private writeHostExecution(request: HostExecutionRequest, principal: Principal) {
    if (!this.canSubmitHostExecution(principal)) return "host_execution_forbidden" as const;
    const profile = this.hostProfile(principal)!;
    const route = profile.modelRoutes?.find(({ id }) => id === request.modelRoute);
    if ((request.modelRoute && !route) || (route?.mode === "execution") !== !!request.model) {
      return "host_model_route_unavailable" as const;
    }
    const { tools, ...storedRequest } = request;
    const allowedCatalogs = tools === undefined ? profile.toolCatalogs : profile.submittedToolCatalogs;
    if (request.toolCatalog && !allowedCatalogs?.some(({ id, version }) =>
      id === request.toolCatalog?.id && version === request.toolCatalog.version)) return "host_tool_catalog_unavailable" as const;
    const key = this.hostExecutionKey(principal, request.externalId);
    const existing = this.db.get<{ id: string; profileId: string; profileVersion: string; routeVersion: string | null; request: string; catalog: string | null }>(`
      SELECT runs.id, h.profile_id AS profileId, h.profile_version AS profileVersion, h.route_version AS routeVersion, h.request,
        h.submitted_tool_catalog AS catalog
      FROM runs JOIN host_executions h ON h.run_id = runs.id WHERE runs.request_key = ?
    `, key);
    if (existing) {
      if (existing.profileId !== profile.id || existing.profileVersion !== profile.version
        || existing.routeVersion !== (route?.version ?? null)
        || this.getRun(existing.id)?.botId !== profile.botId
        || !isDeepStrictEqual(JSON.parse(existing.request), storedRequest)
        || !isDeepStrictEqual(existing.catalog === null ? undefined : JSON.parse(existing.catalog), tools)) return "host_execution_conflict" as const;
      return { execution: this.hostExecutionView(this.getRun(existing.id)!, request), created: false };
    }
    const run = this.insertRun({ botId: profile.botId, input: request.input, key, principal });
    this.db.prepare(`INSERT INTO host_executions (run_id, profile_id, profile_version, route_version, request, submitted_tool_catalog)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(run.id, profile.id, profile.version, route?.version ?? null, JSON.stringify(storedRequest),
        tools === undefined ? null : JSON.stringify(tools));
    const model = route?.model ?? request.model;
    if (model) this.db.prepare("UPDATE runs SET model = ? WHERE id = ?").run(JSON.stringify(model), run.id);
    return { execution: this.hostExecutionView(run, request), created: true };
  }

  getHostExecution(externalId: string, principal: Principal): HostExecution | undefined {
    if (!this.canSubmitHostExecution(principal)) return undefined;
    const row = this.db.get<{ id: string }>("SELECT id FROM runs WHERE request_key = ?", this.hostExecutionKey(principal, externalId));
    const run = row && this.runRecord(row.id);
    const request = run && this.hostExecutionRequest(run.id);
    return run && request && this.authorized(run) ? this.hostExecutionView(this.getRun(run.id)!, request) : undefined;
  }

  retryHostExecution(externalId: string, principal: Principal, expectedAttempt: number) {
    return this.db.transaction(() => {
      const execution = this.getHostExecution(externalId, principal);
      if (!execution) return undefined;
      const run = this.runRecord(execution.run.id)!;
      const attempt = run.attempt ?? 0;
      if (expectedAttempt < attempt) return { execution, created: false };
      if (expectedAttempt !== attempt) return "run_attempt_changed" as const;
      if ((run.state !== "interrupted" && !(run.state === "failed" && run.error === "execution_failed"))
        || this.blockedExecution(run) || run.desktopInputStarted || this.tools.hasNonReplayableCalls(run.id)
        || this.db.get("SELECT 1 FROM run_leases WHERE run_id = ?", run.id)
        || this.db.get("SELECT 1 FROM host_tool_waits WHERE run_id = ? OR child_run_id = ?", run.id, run.id)) {
        return "host_retry_unavailable" as const;
      }
      this.db.prepare(`UPDATE runs SET state = 'queued', error = NULL, output = NULL, desktop_revision = NULL,
        execution_attempt = execution_attempt + 1 WHERE id = ?`).run(run.id);
      this.addEvent(run.id, "queued");
      return { execution: { ...execution, run: this.getRun(run.id)! }, created: true };
    });
  }

  hostExecutionRequest(runId: string): HostExecutionRequest | undefined {
    const row = this.db.get<{ request: string }>("SELECT request FROM host_executions WHERE run_id = ?", runId);
    return row && JSON.parse(row.request) as HostExecutionRequest;
  }

  hostSubmittedTools(runId: string): HostExecutionRequest["tools"] {
    const row = this.db.get<{ catalog: string | null }>("SELECT submitted_tool_catalog AS catalog FROM host_executions WHERE run_id = ?", runId);
    return row?.catalog ? JSON.parse(row.catalog) as HostExecutionRequest["tools"] : undefined;
  }

  hostModelConnection(runId: string): { baseUrl: string; apiKey: string } | undefined {
    const request = this.hostExecutionRequest(runId);
    if (!request?.modelRoute) return undefined;
    const run = this.runRecord(runId);
    if (!run || !this.authorized(run)) throw new Error("Host model route is unavailable");
    const route = this.hostProfile({ userId: run.ownerId, appId: run.appId })?.modelRoutes?.find(({ id }) => id === request.modelRoute);
    if (!route) throw new Error("Host model route is unavailable");
    if (route.mode !== "execution") return { baseUrl: route.baseUrl, apiKey: route.apiKey };
    const gateway = new URL(route.baseUrl);
    gateway.pathname = `${gateway.pathname.replace(/\/+$/, "")}/${encodeURIComponent(request.externalId)}/v1`;
    return { baseUrl: gateway.href, apiKey: route.apiKey };
  }

  private hostExecutionKey({ appId, userId }: ApplicationSubject, externalId: string): string {
    return String.fromCharCode(3) + JSON.stringify([appId, userId, externalId]);
  }

  private hostExecutionView(run: Run, request: HostExecutionRequest): HostExecution {
    const waits = this.db.all<PersistedHostWait>(`SELECT ${hostWaitColumns} FROM host_tool_waits w
      WHERE w.run_id = ? AND w.attempt = ? AND w.resolution_hash IS NULL AND w.cancelled = 0
      ORDER BY w.rowid`, run.id, run.attempt ?? 0).map((wait) => this.viewHostWait(wait));
    return { run, externalId: request.externalId, contextRevision: request.context.revision,
      ...(request.modelRoute && { modelRoute: request.modelRoute }), ...(request.toolCatalog && { toolCatalog: request.toolCatalog }),
      ...(request.model && { model: request.model }),
      ...(waits[0] && { wait: waits[0] }),
      ...(waits.length > 1 && { waits }) };
  }

  private viewHostWait({ callId, kind, reference, expiresAt, requiresClaim }: PersistedHostWait): HostToolWait {
    return { callId, kind, reference, expiresAt: new Date(expiresAt).toISOString(), ...(requiresClaim ? { requiresClaim: true } : {}) };
  }

  parkHostTool(claim: ClaimedRun, callId: string, intent: HostWaitIntent): void {
    this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      const pause = run && this.tools.pause(run.id);
      const call = pause && this.tools.calls(pause).find(({ id }) => id === callId);
      if (!run || run.state !== "running" || !pause?.nativeExecutionId || call?.status !== "executing"
        || !!call.hostApproval !== (intent.kind === "approval") || !this.hostExecutionRequest(run.id) || !this.authorized(run)
        || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", run.id, claim.leaseId)) {
        throw new Error("Host tool wait is unavailable");
      }
      let childRunId: string | null = null;
      if (intent.kind === "child") {
        const child = this.writeHostExecution(intent.request, { userId: run.ownerId, appId: run.appId, scopes: ["bots"] });
        if (typeof child === "string" || !child.created) throw new Error("Host child requires a new execution ID");
        childRunId = child.execution.run.id;
      }
      const reference = intent.kind === "child" ? intent.request.externalId : intent.reference;
      const expiresAt = Date.now() + intent.timeoutMs;
      const needsClaim = intent.kind === "invocation";
      const kind = intent.kind === "invocation" ? "job" : intent.kind;
      this.db.prepare(`INSERT INTO host_tool_waits(call_id, run_id, attempt, kind, reference, expires_at, child_run_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(callId, run.id, run.attempt ?? 0, kind, reference, expiresAt, childRunId);
      if (needsClaim) this.db.prepare("INSERT INTO host_tool_claims (call_id) VALUES (?)").run(callId);
      this.db.prepare("UPDATE tool_pauses SET expires_at = ? WHERE run_id = ?").run(expiresAt, run.id);
      this.addHostWaitEvent(run, { type: "tool.waiting", wait: { callId, kind, reference,
        expiresAt: new Date(expiresAt).toISOString(), ...(needsClaim ? { requiresClaim: true } : {}) } });
      if (kind !== "job") this.addEvent(run.id, kind === "child" ? "waiting_child" : "waiting_user");
    });
  }

  claimHostTool(externalId: string, callId: string, principal: Principal, claimant: string) {
    return this.db.transaction(() => {
      const run = this.getHostExecution(externalId, principal)?.run;
      if (!run) return undefined;
      const attempt = run.attempt ?? 0;
      const wait = this.db.get<PersistedHostWait>(`SELECT ${hostWaitColumns} FROM host_tool_waits w
        WHERE w.run_id = ? AND w.call_id = ? AND w.attempt = ?`, run.id, callId, attempt);
      if (!wait?.requiresClaim) return undefined;
      if (wait.cancelled || wait.resolutionHash !== null || wait.expiresAt <= Date.now() || isTerminal(run.state)) {
        return "host_tool_wait_closed" as const;
      }
      const call = this.db.get<{ name: string; modelToolCallId: string; parameters: string }>(`
        SELECT name, model_call_id AS modelToolCallId, parameters FROM tool_calls
        WHERE id = ? AND run_id = ? AND attempt = ? AND status = 'executing'`, callId, run.id, attempt);
      if (!call) return "host_tool_wait_closed" as const;
      const claimed = this.db.prepare(`UPDATE host_tool_claims SET claimant = ? WHERE call_id = ?
        AND (claimant IS NULL OR claimant = ?)`).run(claimant, callId, claimant).changes;
      if (!claimed) return "host_tool_already_claimed" as const;
      return { callId, modelToolCallId: call.modelToolCallId, name: call.name,
        parameters: JSON.parse(call.parameters) as Record<string, unknown> };
    });
  }

  resolveHostTool(externalId: string, callId: string, principal: Principal, result: HostToolResolution) {
    return this.db.transaction(() => {
      const execution = this.getHostExecution(externalId, principal);
      if (!execution) return undefined;
      const { run } = execution;
      const wait = this.db.get<PersistedHostWait>(`SELECT ${hostWaitColumns} FROM host_tool_waits w
        WHERE w.run_id = ? AND w.call_id = ? AND w.attempt = ?`, run.id, callId, run.attempt ?? 0);
      if (!wait || wait.kind === "child") return undefined;
      if (wait.requiresClaim && (!result.claimant || !this.db.get("SELECT 1 FROM host_tool_claims WHERE call_id = ? AND claimant = ?",
        callId, result.claimant))) return "host_tool_claim_required" as const;
      const hash = this.hostResultHash(result);
      if (wait.resolutionHash !== null) {
        return wait.resolutionHash === hash ? this.viewHostWait(wait) : "host_tool_resolution_conflict" as const;
      }
      if (wait.cancelled || wait.expiresAt <= Date.now() || isTerminal(run.state)) return "host_tool_wait_closed" as const;
      this.finishHostWait(wait, result);
      return this.viewHostWait(wait);
    });
  }

  private hostResultHash({ ok, content }: HostToolResolution): string {
    return createHash("sha256").update(JSON.stringify([ok, content])).digest("hex");
  }

  private finishHostWait(wait: PersistedHostWait, result: HostToolResolution): void {
    if (!this.tools.finishCall(wait.callId, result.ok ? "complete" : "failed", result.content)) {
      throw new Error("Host tool call is no longer waiting");
    }
    this.db.prepare("UPDATE host_tool_waits SET resolution_hash = ? WHERE call_id = ?")
      .run(this.hostResultHash(result), wait.callId);
    this.addHostWaitEvent({ id: wait.runId, attempt: wait.attempt }, { type: "tool.wait_resolved", callId: wait.callId, ok: result.ok });
    if (wait.kind !== "job" && this.getRun(wait.runId)?.state === "running") this.addEvent(wait.runId, "running");
  }

  private addHostWaitEvent(run: Pick<Run, "id" | "attempt">,
    detail: { type: "tool.waiting"; wait: HostToolWait } | { type: "tool.wait_resolved"; callId: string; ok: boolean }): void {
    this.db.prepare("INSERT INTO run_execution_events(run_id, attempt, at, detail) VALUES (?, ?, ?, ?)")
      .run(run.id, run.attempt ?? 0, new Date().toISOString(), JSON.stringify(detail));
    this.db.eventChanged(`run:${run.id}`);
  }

  private collectHostChildren(): void {
    const waits = this.db.all<PersistedHostWait & { childRunId: string }>(`
      SELECT ${hostWaitColumns}, w.child_run_id AS childRunId FROM host_tool_waits w
        JOIN runs child ON child.id = w.child_run_id JOIN runs parent ON parent.id = w.run_id
      WHERE parent.state = 'running' AND parent.execution_attempt = w.attempt
        AND w.resolution_hash IS NULL AND w.cancelled = 0 AND w.expires_at > ?
        AND child.state IN ('succeeded', 'failed', 'interrupted')`, Date.now());
    for (const wait of waits) {
      const parent = this.runRecord(wait.runId);
      const child = this.runRecord(wait.childRunId);
      if (!parent || !child || !this.authorized(parent)) continue;
      const available = child.state === "succeeded" && this.authorized(child);
      this.finishHostWait(wait, available ? { ok: true, content: child.output ?? "" }
        : { ok: false, content: "The child execution did not produce an authorized result." });
    }
  }

  postGroup(groupId: string, input: string, mentionedBotIds: string[], handoffBotId: string | null,
            key: string, principal: Principal, artifactIds: string[] = [], replyToMessageId?: string): GroupSubmission {
    return this.db.transaction(() => {
      const existing = this.groups.messageForKey(groupId, principal.userId, key);
      if (existing) {
        const rootRuns = this.db.all<Run>(`
          SELECT ${runColumns} FROM runs WHERE origin_message_id = ? AND parent_run_id IS NULL ORDER BY rowid
        `, existing.id);
        const handoff = rootRuns[0] && this.runRecord(rootRuns[0].id)?.handoffBotId;
        const existingArtifacts = (existing.artifacts ?? []).map(({ id }) => id);
        if (existing.text !== input || JSON.stringify(existing.mentionedBotIds) !== JSON.stringify(mentionedBotIds)
          || JSON.stringify(existingArtifacts) !== JSON.stringify(artifactIds)
          || existing.replyTo?.messageId !== replyToMessageId
          || (handoff ?? null) !== handoffBotId) return { error: "idempotency_conflict" };
        return { dispatch: { message: existing, runs: rootRuns.map(run => this.withTeamProgress(run)) }, created: false };
      }

      const targets = handoffBotId ? [...mentionedBotIds, handoffBotId] : mentionedBotIds;
      if (targets.some((id) => !this.groups.hasMember(groupId, "bot", id))) return { error: "bot_not_in_group" };
      if (handoffBotId && !this.handoffAllowed(principal, groupId, mentionedBotIds[0], handoffBotId)) {
        return { error: "handoff_policy_denied" };
      }
      const quoted = replyToMessageId ? this.groups.message(groupId, replyToMessageId) : undefined;
      if (replyToMessageId && !quoted) return { error: "quoted_message_not_found" };
      const useRouter = !mentionedBotIds.length && this.policies.messageRouter;
      const routing = useRouter && this.routeGroupMessage(principal, groupId, input, quoted?.authorKind === "bot" ? quoted.authorId : undefined);
      if (useRouter && !routing) return { error: "group_routing_unavailable" };
      const routed = routing ? routing.botIds : mentionedBotIds;
      const planner = routing && routing.kind === "coordinator" ? this.policies.teamPlanner : undefined;
      const tasks = planner ? this.planGroupTeam(planner, principal, groupId, routed[0], input) : [];
      if (tasks === undefined) return { error: "group_routing_unavailable" };
      const artifacts = artifactIds.map((id) => this.tools.artifact(id))
        .filter((file): file is Artifact => file?.groupId === groupId && (file.published || this.ownsUpload(file.id, principal)));
      if (artifacts.length !== artifactIds.length) return { error: "artifact_not_found" };
      for (const file of artifacts) if (!file.published) this.tools.publishArtifact(file.id);
      const author = this.access.getUser(principal.userId)!;
      const message = this.groups.insert(groupId, "user", author.id, author.name, input, mentionedBotIds, key, null,
        "chat", artifacts.map(artifactReference), replyToMessageId, routing || undefined);
      const runs = routed.map((botId) => this.insertRun({
        botId, input, key: `group:${message.id}:${botId}`, principal,
        groupId, originMessageId: message.id, handoffBotId, artifactIds,
      }));
      if (planner && tasks.length) {
        const coordinator = runs[0];
        for (const { botId, instruction, tools } of tasks) {
          const draft = this.insertRun({ botId, input: instruction, key: `team:${coordinator.id}:${botId}`, principal });
          this.groupTeam.record(coordinator.id, draft.id, planner, tools ?? []);
        }
        this.addEvent(coordinator.id, "waiting_child");
        runs[0] = this.withTeamProgress(this.getRun(coordinator.id)!);
      }
      return { dispatch: { message, runs }, created: true };
    });
  }

  private planGroupTeam(planner: GroupTeamPlanner, { userId, appId }: ApplicationSubject, groupId: string,
                        coordinatorId: string, text: string) {
    try {
      const memberBots = this.groups.members(groupId).filter(({ kind }) => kind === "bot").map(({ id, name }) => ({ id, name }));
      const tasks = planner.plan({ userId, appId, groupId, coordinatorId, text, memberBots });
      if (!Array.isArray(tasks) || tasks.length > 4 || new Set(tasks.map(({ botId }) => botId)).size !== tasks.length) return undefined;
      const subject = { userId, appId };
      if (tasks.length && !this.access.canUse(subject, "bots")) return undefined;
      return tasks.every(task => task.botId !== coordinatorId && memberBots.some(({ id }) => id === task.botId)
        && this.hasBotGrant(task.botId, subject) && this.handoffAllowed(subject, groupId, coordinatorId, task.botId)
        && typeof task.instruction === "string" && task.instruction.trim().length && task.instruction.length <= 12_000
        && (task.tools === undefined || Array.isArray(task.tools) && task.tools.length <= 16
          && task.tools.every((name: unknown) => typeof name === "string" && /^[a-zA-Z0-9_-]{1,63}$/.test(name)))) ? tasks : undefined;
    } catch { return undefined; }
  }

  isTeamDraft(runId: string): boolean {
    return this.groupTeam.task(runId) !== undefined;
  }

  teamDraftToolAllowed(runId: string, name: string, effect: string): boolean {
    const task = this.groupTeam.task(runId);
    return !!task && effect === "read" && (JSON.parse(task.tools) as string[]).includes(name);
  }

  private routeGroupMessage({ userId, appId }: ApplicationSubject, groupId: string, text: string,
                            quotedBotId?: string): GroupRouteDecision | undefined {
    const memberBots = this.groups.members(groupId).filter(({ kind }) => kind === "bot").map(({ id, name }) => ({ id, name }));
    const memberBotIds = memberBots.map(({ id }) => id);
    const members = new Set(memberBotIds);
    try {
      const result = this.policies.messageRouter?.route({ userId, appId, groupId, text, memberBots, memberBotIds,
        mentionedBotIds: [], quotedBotId, recentBotId: this.groups.recentBot(groupId), senderIsHuman: this.access.getUser(userId)?.kind !== "service" });
      if (!result) return undefined;
      const routed = "kind" in result ? result.botIds : result;
      if (!Array.isArray(routed) || routed.length > 8) return undefined;
      const selected: string[] = [...routed];
      if (new Set(selected).size !== selected.length || selected.some(id => !members.has(id))) return undefined;
      if (!selected.length) return "kind" in result && result.kind !== "quiet" ? undefined : { kind: "quiet", botIds: [] };
      const kind = "kind" in result ? result.kind : selected.length === 1 ? "respond" : "multiple";
      if ((kind === "respond" || kind === "coordinator") && selected.length === 1
        || kind === "multiple" && selected.length >= 2) return { kind, botIds: selected };
    } catch {
      return undefined;
    }
  }

  private handoffAllowed({ userId, appId }: ApplicationSubject, groupId: string, fromBotId: string, toBotId: string): boolean {
    if (!this.policies.handoffPolicy) return true;
    try {
      return this.policies.handoffPolicy.allows({ userId, appId, groupId, fromBotId, toBotId }) === true;
    } catch {
      return false;
    }
  }

  canConfigureAutomation(principal: Pick<Principal, "userId" | "appId">, botId: string, target: AutomationRoute): boolean {
    const { conversationId, groupId, handoffBotId } = target;
    if (this.features.destination(groupId, handoffBotId)) return false;
    if (!this.access.canUse(principal, "bots") || !this.ownsBot(botId, principal.userId)) return false;
    if (conversationId) return !groupId && !handoffBotId && this.getConversation(conversationId, principal.userId)?.botId === botId;
    if (!groupId) return !handoffBotId;
    return this.access.canUse(principal, "groups") && this.groups.hasMember(groupId, "user", principal.userId)
      && this.groups.hasMember(groupId, "bot", botId)
      && (!handoffBotId || (handoffBotId !== botId && this.groups.hasMember(groupId, "bot", handoffBotId)
        && this.handoffAllowed(principal, groupId, botId, handoffBotId)));
  }

  acceptsConversationSchedule(scope: Readonly<ToolScope>): boolean {
    if (!this.features.enabled("schedules")) return false;
    const run = this.runRecord(scope.runId);
    return !!run && !run.triggerSource && !run.parentRunId && this.access.isHuman(run.ownerId) && !!(run.conversationId || run.groupId)
      && run.ownerId === scope.userId && run.appId === scope.appId && run.botId === scope.botId
      && run.conversationId === scope.conversationId && run.groupId === scope.groupId
      && this.authorized(run) && this.canConfigureAutomation(scope, scope.botId, scope);
  }

  registerConversationSchedule(context: Readonly<ToolContext>, now = Date.now()): string {
    context.signal.throwIfAborted();
    return this.db.transaction(() => {
      const pause = this.tools.pause(context.runId);
      const call = pause && this.tools.calls(pause).find(({ id }) => id === context.callId);
      if (!call || call.name !== conversationScheduleTool || call.effect !== "write" || call.status !== "executing"
        || this.actions.get(call.id)?.status !== "approved") throw new Error("Schedule call has no active approval");
      const finish = (status: "complete" | "failed", content: string) => {
        if (!this.tools.finishCall(call.id, status, content)) throw new Error("Schedule call is no longer active");
        return content;
      };
      if (!this.acceptsConversationSchedule(context)) return finish("failed", "The conversation schedule is no longer available.");
      const { name, instruction, startAtLocal, timeZone, cadence } = call.parameters;
      if (typeof name !== "string" || !name.trim() || name.length > 100 || typeof instruction !== "string"
        || !instruction.trim() || instruction.length > 8_000 || typeof startAtLocal !== "string" || typeof timeZone !== "string"
        || timeZone.length > 64 || !validWallClock(startAtLocal, timeZone)
        || (cadence !== "once" && cadence !== "daily" && cadence !== "weekly" && cadence !== "weekdays")) {
        return finish("failed", "The approved schedule has an invalid local date, time zone, cadence, or instruction.");
      }
      const spec = { name, instruction, startAtLocal, timeZone, cadence, botId: context.botId,
        conversationId: context.conversationId ?? undefined, groupId: context.groupId ?? undefined } as const;
      const due = nextScheduledAt(spec, now);
      if (due === null) return finish("failed", "The approved schedule time has already passed.");
      const rule = this.schedules.create(spec, context, due, cadence === "once");
      return finish("complete", `Scheduled ${rule.id} (${rule.cadence}). Next run: ${rule.nextRunAt} in UTC. Results return here.`);
    });
  }

  withLatestAutomation<Rule extends { id: string; conversationId: string | null }>(source: AutomationSource, rules: Rule[], principal: Principal):
  (Rule & { latestResult: AutomationLatestResult | null; conversationPreview?: string | null })[] {
    if (!rules.length) return [];
    const { table, rule, time } = automationHistory[source];
    const occurrenceStatus = source === "schedule" ? "d.status" : "NULL";
    const noRun = source === "schedule" ? "candidate.run_id IS NULL OR" : "";
    const rows = this.db.all<{ ruleId: string; at: string; runId: string | null; runState: RunState | null;
      occurrenceStatus: Exclude<ScheduleOccurrence["status"], "enqueued"> | null; replyDeliveryStatus: ReplyDeliveryStatus | null }>(`
      SELECT d.${rule} AS ruleId, d.${time} AS at, d.run_id AS runId,
        ${projectedState} AS runState, ${occurrenceStatus} AS occurrenceStatus, ${automationReplyStatus} AS replyDeliveryStatus
      FROM json_each(?) ids JOIN ${table} d ON d.rowid = (
        SELECT candidate.rowid FROM ${table} candidate LEFT JOIN runs ON runs.id = candidate.run_id
        WHERE candidate.${rule} = ids.value AND (${noRun} (runs.id IS NOT NULL AND ${visibleRunFilter}))
        ORDER BY candidate.rowid DESC LIMIT 1
      ) LEFT JOIN runs ON runs.id = d.run_id
    `, JSON.stringify(rules.map(({ id }) => id)), ...visibility(principal));
    const latest = new Map<string, AutomationLatestResult>();
    for (const { ruleId, at, runId, runState, occurrenceStatus: status, replyDeliveryStatus } of rows) {
      if (runId && runState) latest.set(ruleId, { at, runId, runState, ...(replyDeliveryStatus ? { replyDeliveryStatus } : {}) });
      else if (status) latest.set(ruleId, { at, occurrenceStatus: status });
    }
    const previews = this.conversations.privatePreviews(rules.flatMap(({ conversationId }) => conversationId ? [conversationId] : []),
      principal.userId, principal.appId, true);
    return rules.map((rule) => {
      const preview = previews.get(rule.conversationId ?? "");
      return { ...rule, latestResult: latest.get(rule.id) ?? null, ...(preview !== undefined ? { conversationPreview: preview } : {}) };
    });
  }

  automationDeliveries(source: "webhook" | "composio", ruleId: string, principal: Principal): AutomationDelivery[] {
    const deliveries = source === "webhook"
      ? "SELECT rowid AS ordinal, external_id AS eventId, at AS acceptedAt, run_id AS runId FROM webhook_deliveries WHERE webhook_id = ?"
      : "SELECT rowid AS ordinal, event_id AS eventId, accepted_at AS acceptedAt, run_id AS runId FROM connector_trigger_deliveries WHERE trigger_id = ?";
    return this.db.all<Omit<AutomationDelivery, "replyDeliveryStatus"> & { replyDeliveryStatus: ReplyDeliveryStatus | null }>(`
      SELECT eventId, acceptedAt, runId, ${projectedState} AS runState, runs.error AS runError, runs.execution_attempt AS runAttempt,
        ${automationReplyStatus} AS replyDeliveryStatus
      FROM (${deliveries}) d JOIN runs ON runs.id = d.runId WHERE ${visibleRunFilter}
      ORDER BY d.ordinal DESC LIMIT 100
    `, ruleId, ...visibility(principal)).map(({ runAttempt, replyDeliveryStatus, ...entry }) => {
      const stage = this.latestFailureStage(entry.runId, entry.runState, entry.runError);
      const canRetry = this.mayRetryAutomation({ id: entry.runId, state: entry.runState, triggerSource: source }, principal);
      return { ...entry, ...(replyDeliveryStatus ? { replyDeliveryStatus } : {}),
        ...(stage ? { failureStage: stage } : {}), ...(canRetry ? { canRetry: true, runAttempt } : {}) };
    });
  }

  scheduleHistory(id: string, principal: Principal): ScheduleOccurrence[] {
    const entries = this.schedules.history(id);
    const runIds = entries.flatMap(({ runId }) => runId ? [runId] : []);
    if (!runIds.length) return entries;
    const outcomes = this.db.all<Pick<Run, "id" | "state" | "error" | "attempt"> & { replyDeliveryStatus: ReplyDeliveryStatus | null }>(`
      SELECT id, ${projectedState} AS state, error, execution_attempt AS attempt, ${automationReplyStatus} AS replyDeliveryStatus
      FROM runs
      WHERE id IN (${runIds.map(() => "?").join(", ")}) AND ${visibleRunFilter}
    `, ...runIds, ...visibility(principal));
    const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
    return entries.map((entry) => {
      if (!entry.runId) return entry;
      const run = byId.get(entry.runId);
      if (!run) return { ...entry, runId: null };
      const canRetry = this.mayRetryAutomation({ ...run, triggerSource: "schedule" }, principal);
      const stage = this.latestFailureStage(run.id, run.state, run.error);
      return { ...entry, runState: run.state, runError: run.error,
        ...(run.replyDeliveryStatus ? { replyDeliveryStatus: run.replyDeliveryStatus } : {}), ...(stage ? { failureStage: stage } : {}),
        ...(canRetry ? { canRetry: true, runAttempt: run.attempt } : {}) };
    });
  }

  fireWebhook(rule: WebhookRecord, eventId: string, rawDigest: string, input: string): WebhookReceipt | "conflict" | "unavailable" {
    return this.db.transaction(() => {
      const current = this.webhooks.get(rule.id);
      if (!this.features.enabled("webhooks") || !current || current.credential !== rule.credential || current.authentication !== rule.authentication
        || !this.canConfigureAutomation(current, current.botId, current)) {
        return "unavailable";
      }
      const prior = this.webhooks.findDelivery(rule.id, eventId);
      if (prior) return prior.payloadHash === rawDigest ? { runId: prior.runId, duplicate: true } : "conflict";
      const run = this.enqueueAutomation(current, "webhook", input, `webhook:${rule.id}:${eventId}`);
      this.webhooks.recordDelivery(rule.id, eventId, rawDigest, run.id);
      return { runId: run.id, duplicate: false };
    });
  }

  fireConnectorEvent(ruleId: string, event: VerifiedTriggerEvent, eventId: string, hash: string, acceptNew = true):
  WebhookReceipt | "conflict" | "unavailable" | "invalid_input" {
    return this.db.transaction(() => {
      const rule = this.connectorTriggers.get(ruleId);
      if (!this.features.enabled("connector-triggers") || !rule?.enabled) return "unavailable";
      const account = this.connections.account(rule.connectionId);
      if (!account || account.status !== "active"
        || rule.remoteId !== event.triggerId || rule.trigger !== event.triggerSlug || account.remoteId !== event.accountId
        || account.userId !== rule.userId || account.userId !== event.userId || account.authConfigId !== event.authConfigId
        || !this.access.canUse(rule, "connections") || !this.canConfigureAutomation(rule, rule.botId, rule)) {
        return "unavailable";
      }
      const prior = this.connectorTriggers.delivery(rule.id, eventId);
      if (prior) return prior.hash === hash ? { runId: prior.runId, duplicate: true } : "conflict";
      if (!acceptNew) return "unavailable";
      if (rule.reboundAt !== null && (event.occurredAt === undefined
        || !Number.isSafeInteger(event.occurredAt) || event.occurredAt < rule.reboundAt)) return "unavailable";
      const input = webhookInput(rule.instruction, rule.payloadFields, event.payload);
      if (!input) return "invalid_input";
      const run = this.enqueueAutomation(rule, "composio", input, `composio:${rule.id}:${eventId}`, account.id);
      this.connectorTriggers.record(rule.id, eventId, hash, run.id);
      return { runId: run.id, duplicate: false };
    });
  }

  processScheduledRun(id: string, now: number, activeSince: number): ScheduleOccurrence | undefined {
    return this.db.transaction(() => {
      const rule = this.schedules.get(id);
      if (!this.features.enabled("schedules") || !rule?.enabled || rule.nextDue === null || rule.nextDue > now) return undefined;
      const firstDue = rule.nextDue;
      const earliestEligible = Math.max(activeSince, now - 60_000);
      const catchUp = rule.cadence === "once" && rule.catchUp === 1;
      let due = !catchUp && firstDue < earliestEligible ? nextScheduledAt(rule, earliestEligible - 1) : firstDue;
      if (due === null || due > now) {
        this.schedules.advance(id, due);
        return this.schedules.recordMissed(rule, firstDue, earliestEligible);
      }
      let next = nextScheduledAt(rule, due);
      while (next !== null && next <= now) {
        due = next;
        next = nextScheduledAt(rule, due);
      }
      if (due > firstDue) this.schedules.recordMissed(rule, firstDue, due);
      const key = `automatic:${due}`;
      let occurrence: ScheduleOccurrence;
      if (this.features.destination(rule.groupId, rule.handoffBotId)) {
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "capability_unavailable", null);
      } else if (!this.canConfigureAutomation(rule, rule.botId, rule)) {
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "authorization_revoked", null);
      } else if (this.schedules.hasActiveRun(id)) {
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "busy", null);
      } else {
        const run = this.enqueueAutomation(rule, "schedule", rule.instruction, `schedule:${id}:${key}`);
        occurrence = this.schedules.recordOccurrence(id, key, due, "automatic", "enqueued", run.id);
      }
      this.schedules.advance(id, next);
      return occurrence;
    });
  }

  runScheduleNow(id: string, key: string, now: number): ScheduleOccurrence | undefined {
    return this.db.transaction(() => {
      const rule = this.schedules.get(id);
      if (!this.features.enabled("schedules") || !rule || !this.canConfigureAutomation(rule, rule.botId, rule)) return undefined;
      const occurrenceKey = `manual:${key}`;
      const prior = this.schedules.findOccurrence(id, occurrenceKey);
      if (prior) return prior;
      const run = this.enqueueAutomation(rule, "schedule", rule.instruction, `schedule:${id}:${occurrenceKey}`);
      return this.schedules.recordOccurrence(id, occurrenceKey, now, "manual", "enqueued", run.id);
    });
  }

  setScheduleEnabled(id: string, enabled: boolean, now: number): Schedule {
    return this.db.transaction(() => {
      const rule = this.schedules.get(id)!;
      if (!!rule.enabled === enabled) return this.schedules.view(rule);
      if (enabled && rule.nextDue !== null && rule.nextDue < now) {
        const due = rule.nextDue;
        this.schedules.recordMissed(rule, due, now);
        this.schedules.advance(id, nextScheduledAt(rule, now - 1));
      }
      this.schedules.setEnabled(id, enabled);
      return this.schedules.view(this.schedules.get(id)!);
    });
  }

  private enqueueAutomation(target: AutomationTarget, source: AutomationSource, input: string,
                            key: string, originConnectionId?: string): Run {
    const { conversationId, groupId, botId, handoffBotId } = target;
    const author = this.access.getUser(target.userId)!;
    const label = { webhook: "Webhook", schedule: "Schedule", composio: "Composio" }[source];
    const kickoff = groupId && this.groups.insert(groupId, "user", author.id, author.name,
      `${label} · ${target.name}`, [botId], null, null, source);
    return this.insertRun({ botId, conversationId, groupId, handoffBotId, input, originMessageId: kickoff ? kickoff.id : null,
      originConnectionId, triggerSource: source, triggerName: target.name, key, principal: target });
  }

  private insertRun(options: {
    botId: string; input: string; key: string; principal: Pick<Principal, "userId" | "appId">;
    conversationId?: string | null; groupId?: string | null; originMessageId?: string | null; originConnectionId?: string | null;
    parentRunId?: string | null; handoffBotId?: string | null; handoffText?: string | null;
    handoffInstruction?: string; artifactIds?: string[];
    triggerSource?: AutomationSource | null; triggerName?: string | null; messageKey?: string;
    attachments?: ArtifactReference[]; replyToMessageId?: string;
  }): Run {
    const id = randomUUID();
    let originMessageId = options.originMessageId ?? null;
    if (!originMessageId && options.conversationId) {
      const author = this.access.getUser(options.principal.userId)!;
      originMessageId = this.conversations.insert({ conversationId: options.conversationId, authorKind: "user",
        authorId: author.id, authorName: author.name, text: options.input,
        key: options.messageKey, artifacts: options.attachments, source: options.triggerSource ?? "chat",
        replyToMessageId: options.replyToMessageId }).id;
    }
    this.db.prepare(`
      INSERT INTO runs (id, bot_id, conversation_id, input, state, request_key, owner_id, application_id,
        group_id, origin_message_id, parent_run_id, handoff_bot_id, handoff_text, origin_connection_id, handoff_instruction,
        trigger_source, trigger_name, bot_profile_version)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT profile_version FROM bots WHERE id = ?))
    `).run(id, options.botId, options.conversationId ?? options.groupId ?? null, options.input, options.key, options.principal.userId,
      options.principal.appId, options.groupId ?? null, originMessageId, options.parentRunId ?? null,
      options.handoffBotId ?? null, options.handoffText ?? null, options.originConnectionId ?? null, options.handoffInstruction ?? null,
      options.triggerSource ?? null, options.triggerName ?? null, options.botId);
    if (options.artifactIds?.length) {
      const grant = this.db.prepare("INSERT INTO run_artifact_inputs (run_id, artifact_id) VALUES (?, ?)");
      for (const artifactId of options.artifactIds) grant.run(id, artifactId);
    }
    this.addEvent(id, "queued");
    return this.getRun(id)!;
  }

  specialist(id: string) {
    return this.db.get<Pick<Subagent, "mode" | "role" | "name"> & { rootId: string; attempt: number }>(
      "SELECT root_id AS rootId, attempt, mode, role, name FROM subagent_tasks WHERE child_id = ?", id);
  }

  subagents(root: Pick<Run, "id" | "attempt">): Subagent[] {
    return this.db.all<Pick<Subagent, "id" | "name" | "role" | "mode">>(
      "SELECT child_id AS id, name, role, mode FROM subagent_tasks WHERE root_id = ? AND attempt = ? ORDER BY rowid",
      root.id, root.attempt ?? 0).map(task => {
      const child = this.runRecord(task.id)!;
      return { ...task, state: child.state, error: child.error,
        output: child.state === "succeeded" && this.authorized(child) ? child.output : null };
    });
  }

  applySubagent(root: ClaimedRun, callId: string, command: SubagentCommand, canSteer: (run: Run) => boolean) {
    return this.db.transaction(() => {
      const parent = this.runRecord(root.id);
      if (!parent || parent.state !== "running" || !parent.conversationId || parent.groupId || parent.triggerSource
        || !this.features.enabled("subagents") || !this.features.enabled("local-tools") || !this.authorized(parent)
        || !this.db.get("SELECT 1 FROM run_leases WHERE id = ? AND run_id = ?", root.leaseId, root.id)
        || !this.db.get("SELECT 1 FROM tool_calls WHERE id = ? AND run_id = ? AND status = 'executing'", callId, root.id)) {
        throw new Error("Specialist operation unavailable");
      }
      const finish = (value: unknown) => {
        if (!this.tools.finishCall(callId, "complete", JSON.stringify(value))) throw new Error("Specialist call closed");
        return { waiting: false };
      };
      const tasks = this.subagents(root);
      if (command.action === "list") return finish(tasks.map(({ output, ...item }) => item));
      const task = tasks.find(item => item.name === command.name);
      if (command.action === "start") {
        if (task) return finish({ error: "Name already in use", id: task.id, state: task.state });
        if (tasks.filter(item => !isTerminal(item.state)).length >= 2) return finish({ error: "Wait for an active specialist first." });
        if (!command.task.trim() || !this.inputArtifactContextAvailable(root.id, command.artifactIds)) {
          return finish({ error: "Provide an assignment and only authorized input files." });
        }
        const child = this.insertRun({ botId: root.botId, input: command.task, key: `subagent:${callId}`,
          principal: { userId: parent.ownerId, appId: parent.appId }, artifactIds: command.artifactIds });
        this.db.prepare(`UPDATE runs SET (bot_profile_version, model) = (SELECT bot_profile_version, model FROM runs WHERE id = ?) WHERE id = ?`)
          .run(root.id, child.id);
        this.db.prepare(`INSERT INTO subagent_tasks(child_id,root_id,attempt,name,mode,role) VALUES (?,?,?,?,?,?)`)
          .run(child.id, root.id, root.attempt ?? 0, command.name, command.mode, command.role);
        return finish({ id: child.id, name: command.name, state: "queued" });
      }
      if (!task) return finish({ error: "Unknown specialist" });
      if (isTerminal(task.state)) return finish(task);
      if (command.action === "message") {
        const child = this.getRun(task.id)!;
        const result = this.steering.submit(child, child.attempt, callId, command.text, canSteer(child), true);
        return finish(typeof result === "string" ? { error: result } : result.receipt);
      }
      if (command.action === "interrupt") {
        const pause = this.tools.pause(task.id);
        this.stopSpecialist(task.id);
        finish({ id: task.id, state: "cancelled" });
        return { waiting: false, stopped: { id: task.id, pause } };
      }
      this.db.prepare("UPDATE subagent_tasks SET wait_call = ? WHERE child_id = ?").run(callId, task.id);
      this.addEvent(root.id, "waiting_child");
      return { waiting: true };
    });
  }

  private stopSpecialist(id: string) {
    if (!this.db.prepare("UPDATE runs SET state = 'interrupted', error = 'cancelled' WHERE id = ? AND state IN ('running','queued')").run(id).changes) return;
    this.interruptTools(id);
    this.clearRunOutput(id);
    this.addEvent(id, "cancelled");
  }

  private resolveSpecialistWait(id: string, steered = false) {
    const waiting = this.db.get<{ callId: string; rootId: string; attempt: number }>(
      "SELECT wait_call AS callId, root_id AS rootId, attempt FROM subagent_tasks WHERE child_id = ? AND wait_call IS NOT NULL", id);
    if (!waiting) return;
    this.db.prepare("UPDATE subagent_tasks SET wait_call = NULL WHERE child_id = ?").run(id);
    const parent = this.runRecord(waiting.rootId);
    if (!parent || isTerminal(parent.state) || (parent.attempt ?? 0) !== waiting.attempt) return;
    const task = this.subagents(parent).find(item => item.id === id);
    const content = steered ? { id, status: "Parent received a new instruction. Check the assignment before waiting again." } : task;
    if (this.tools.finishCall(waiting.callId, "complete", JSON.stringify(content))) this.addEvent(parent.id, "running");
  }

  hasOutstandingWork(): boolean {
    return this.tools.hasPauses() || !!this.db.get("SELECT 1 FROM runs WHERE state = 'queued' LIMIT 1");
  }

  queueState(): { queued: number; waitingUser: number; waitingChild: number; waitingComputer?: number } {
    const counts = this.db.all<{ projected: RunState; total: number }>(`
      SELECT ${projectedState} AS projected, COUNT(*) AS total FROM runs WHERE state IN ('queued', 'running') GROUP BY projected
    `);
    const states = new Map(counts.map(({ projected, total }) => [projected, total]));
    const waitingComputer = states.get("waiting_computer");
    return { queued: states.get("queued") ?? 0, waitingUser: states.get("waiting_user") ?? 0, waitingChild: states.get("waiting_child") ?? 0,
      ...(waitingComputer ? { waitingComputer } : {}) };
  }

  claim(workerId?: string): ClaimedRun | undefined {
    return this.db.transaction(() => {
      this.collectHostChildren();
      const resumable = this.db.get<Run>(`
        SELECT ${runColumns} FROM runs WHERE state = 'running'
        AND EXISTS (SELECT 1 FROM tool_pauses p WHERE p.run_id = runs.id AND (p.desktop_retry_at IS NULL OR p.desktop_retry_at <= ?))
        AND NOT ${pendingUserAction} AND NOT ${pendingSpecialist} AND NOT EXISTS (SELECT 1 FROM host_tool_waits w WHERE ${pendingHostWait}) AND NOT ${isLeased}
        ORDER BY rowid LIMIT 1
      `, Date.now());
      const run = resumable ?? this.db.get<Run>(`
        SELECT ${runColumns} FROM runs WHERE state = 'queued' AND NOT ${awaitingTeam} AND NOT ${isLeased} AND NOT EXISTS (
          SELECT 1 FROM runs prior WHERE prior.bot_id = runs.bot_id
          AND prior.conversation_id = runs.conversation_id
          AND ((prior.state = 'queued' AND (prior.queue_order, prior.rowid) < (runs.queue_order, runs.rowid))
            OR (prior.state = 'running' AND NOT EXISTS (SELECT 1 FROM runs child WHERE child.parent_run_id = prior.id))
            OR EXISTS (SELECT 1 FROM run_leases lease WHERE lease.run_id = prior.id))
        ) ORDER BY queue_order, rowid LIMIT 1
      `);
      if (!run) return undefined;
      const leaseId = randomUUID();
      this.db.prepare("INSERT INTO run_leases (run_id, id, acquired_at, worker_id) VALUES (?, ?, ?, ?)")
        .run(run.id, leaseId, new Date().toISOString(), workerId ?? null);
      this.db.prepare(`INSERT INTO run_attempt_executions (run_id, attempt, execution_id, worker_id) VALUES (?, ?, ?, ?)
        ON CONFLICT (run_id, attempt) DO UPDATE SET execution_id = excluded.execution_id, worker_id = excluded.worker_id`)
        .run(run.id, run.attempt ?? 0, leaseId, workerId ?? null);
      if (!resumable) {
        this.db.prepare("INSERT INTO undispatched_run_leases (lease_id) VALUES (?)").run(leaseId);
        this.db.prepare("UPDATE runs SET state = 'running' WHERE id = ?").run(run.id);
        this.addEvent(run.id, "running");
      }
      return { ...run, state: "running", leaseId, workerId,
        ...(run.state === "waiting_computer" ? { resumingComputerWait: true } : {}) };
    });
  }

  releaseRunLease(run: ClaimedRun): void {
    this.db.prepare("DELETE FROM run_leases WHERE run_id = ? AND id = ?").run(run.id, run.leaseId);
  }

  waitForComputer(run: ClaimedRun, retryAt: number): void {
    this.db.transaction(() => {
      const previous = this.db.get<{ retryAt: number | null }>("SELECT desktop_retry_at AS retryAt FROM tool_pauses WHERE run_id = ?", run.id);
      const changed = this.db.prepare(`UPDATE tool_pauses SET desktop_retry_at = ? WHERE run_id = ?
        AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = tool_pauses.run_id AND id = ?)`).run(retryAt, run.id, run.leaseId).changes;
      if (changed && previous?.retryAt === null) this.addEvent(run.id, "waiting_computer");
    });
  }

  resumeFromComputerWait(run: ClaimedRun): void {
    this.db.transaction(() => {
      const changed = this.db.prepare(`UPDATE tool_pauses SET desktop_retry_at = NULL WHERE run_id = ? AND desktop_retry_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = tool_pauses.run_id AND id = ?)`).run(run.id, run.leaseId).changes;
      if (changed) this.addEvent(run.id, "running");
    });
  }

  nextComputerRetry(): number | null {
    return this.db.get<{ at: number | null }>(`SELECT MIN(desktop_retry_at) AS at FROM tool_pauses
      WHERE NOT EXISTS (SELECT 1 FROM run_leases WHERE run_id = tool_pauses.run_id)`)!.at;
  }

  beginRunDispatch(run: ClaimedRun): void {
    const begun = this.db.prepare(`
      DELETE FROM undispatched_run_leases WHERE lease_id = ? AND EXISTS (
        SELECT 1 FROM run_leases l JOIN runs r ON r.id = l.run_id WHERE l.id = ? AND r.id = ? AND r.state = 'running'
      )
    `).run(run.leaseId, run.leaseId, run.id);
    if (!begun.changes) throw new Error("Run dispatch no longer owns an unstarted lease");
  }

  requeueUnstarted(run: ClaimedRun): void {
    this.db.transaction(() => this.requeueClaim(run.id, run.leaseId));
  }

  private requeueClaim(runId: string, leaseId: string): void {
    const update = this.db.prepare(`UPDATE runs SET state = 'queued' WHERE id = ? AND state = 'running'
      AND EXISTS (SELECT 1 FROM run_leases WHERE run_id = runs.id AND id = ?)`);
    if (!update.run(runId, leaseId).changes) return;
    this.db.prepare("DELETE FROM agent_requests WHERE run_id = ? AND context_execution_id = ?").run(runId, leaseId);
    this.db.prepare("DELETE FROM context_snapshots WHERE run_id = ? AND execution_id = ?").run(runId, leaseId);
    this.addEvent(runId, "queued", true);
  }

  startToolPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
                 workerId?: string, nativeExecutionId?: string): void {
    this.db.transaction(() => this.writeToolPause(runId, continuation, calls, expiresAt, workerId, nativeExecutionId));
  }

  private writeToolPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
                         workerId?: string, nativeExecutionId?: string): void {
    if (this.tools.pause(runId)) this.tools.clearPause(runId);
    const actions = this.tools.createPause(runId, continuation, calls, expiresAt, workerId, nativeExecutionId);
    for (const action of actions) this.actions.open(action, expiresAt);
    if (actions.length) this.addEvent(runId, "waiting_user");
    for (const { id } of actions) this.addDetailEvent(runId, "action.required", id);
  }

  toolContext(runId: string, callId: string, signal: AbortSignal): ToolContext | undefined {
    const scope = this.toolScope(runId);
    return scope && { ...scope, callId, signal };
  }

  private waitingSpecialist(id: string) {
    return this.db.get<{ id: string }>("SELECT child_id AS id FROM subagent_tasks WHERE root_id = ? AND wait_call IS NOT NULL", id);
  }

  toolScope(runId: string, includeQueued = false): ToolScope | undefined {
    const run = this.runRecord(runId);
    const hosted = this.hostExecutionRequest(runId);
    if (!run || (!openForSteering(run.state) && !(includeQueued && run.state === "queued")
      && !(run.state === "waiting_child" && (hosted || this.waitingSpecialist(run.id)))) || !this.authorized(run)) return undefined;
    const explicitSkill = run.conversationId && !run.triggerSource && !hosted
      ? /^\/([a-z0-9][a-z0-9-]{0,63})(?:\s|$)/.exec(run.input)?.[1] : undefined;
    return { ...(explicitSkill && { explicitSkill }), runId, botId: run.botId, userId: run.ownerId, appId: run.appId, groupId: run.groupId,
      conversationId: run.conversationId, triggerSource: run.triggerSource,
      ...(hosted && { hostExecution: { externalId: hosted.externalId, contextRevision: hosted.context.revision,
        ...(hosted.toolCatalog && { toolCatalog: hosted.toolCatalog }) } }) };
  }

  resolveAction(action: ActionRequest, resolution: ActionResolution, actor?: { id: string; image?: string }): ActionRequest {
    return this.db.transaction(() => {
      const changed = this.writeActionResolution(action, resolution, actor?.id);
      const resolved = this.actions.get(action.id)!;
      if (changed && actor?.image && resolved.status === "answered") this.tools.rememberImage(action.id, actor.image);
      return resolved;
    });
  }

  private writeActionResolution(action: ActionRequest, resolution: ActionResolution, actorId?: string): boolean {
    if (!this.actions.resolve(action.id, resolution, actorId)) return false;
    if (!this.tools.answerCall(action.id, resolution)) throw new Error("The tool call is no longer pending");
    this.addDetailEvent(action.runId, "action.resolved", action.id);
    if (this.getRun(action.runId)?.state === "running") this.addEvent(action.runId, "running");
    return true;
  }

  hasComputerHandback(computerId: string, digest: Buffer, holder: string, now: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM computer_handback_receipts
      WHERE computer_id = ? AND lease_digest = ? AND holder = ? AND expires_at > ?`).get(computerId, digest, holder, now);
  }

  completeComputerHandback(computerId: string, digest: Buffer, holder: string, now: number,
                           handback?: ComputerHandbackAction): boolean {
    const changed = this.db.transaction(() => {
      const answered = !!handback && this.writeActionResolution(handback.action,
        { decision: "answer", text: handback.text }, handback.userId);
      if (answered && handback?.image) this.tools.rememberImage(handback.action.id, handback.image);
      this.db.prepare("DELETE FROM computer_handback_receipts WHERE expires_at <= ?").run(now);
      this.db.prepare(`INSERT INTO computer_handback_receipts (computer_id, lease_digest, holder, expires_at)
        VALUES (?, ?, ?, ?)`).run(computerId, digest, holder, now + computerHandbackReceiptMs);
      return answered;
    });
    return changed;
  }

  expireToolPauses(now: number): ToolPause[] {
    return this.db.transaction(() => {
      const expired = this.tools.expired(now);
      for (const pause of expired) {
        const run = this.getRun(pause.runId);
        if (run) this.settle(run, "interrupted", null, "action_expired");
      }
      return expired;
    });
  }

  interruptLostContinuations(workerId: string): string[] {
    return this.db.transaction(() => {
      const lost = this.tools.lostContinuations(workerId);
      for (const { runId } of lost) {
        const run = this.getRun(runId);
        if (run) this.settle(run, "interrupted", null, "continuation_unavailable");
      }
      return lost.map(({ runId }) => runId);
    });
  }

  recordWorkerReconnect(runId: string, executionId: string, start: number, end: number): void {
    this.db.prepare("INSERT OR IGNORE INTO step_timing VALUES (?, 'worker_reconnect', ?, ?, ?)").run(runId, executionId, start, end);
  }

  finishTool(id: string, status: "complete" | "failed" | "unknown", content: string, artifact?: SavedArtifact,
             image?: string, memoryReferences?: readonly { id: string; version: number; text: string }[]): void {
    this.db.transaction(() => {
      const finished = this.tools.finishCall(id, status, content);
      if (finished && artifact) this.tools.registerArtifact(artifact, artifact.sha256);
      if (finished && image) this.tools.rememberImage(id, image);
      if (finished && memoryReferences?.length) {
        this.db.prepare("UPDATE tool_calls SET memory_refs = ? WHERE id = ?").run(JSON.stringify(memoryReferences), id);
      }
    });
  }

  publishArtifact(id: string, principal: Principal): Artifact | "pending" | undefined {
    return this.db.transaction(() => {
      const artifact = this.tools.artifact(id);
      if (!artifact?.groupId || !artifact.runId || !this.features.enabled("group-chat")
        || !this.deliveryOwner(artifact.runId, principal)) return undefined;
      if (artifact.published) return artifact;
      const delivery = this.deliveries.prepare(artifact.runId, artifact.groupId, artifact.id);
      const result = this.deliverArtifact(delivery, artifact, principal.userId);
      return result.status === "published" ? this.tools.artifact(id)! : "pending";
    });
  }

  listResultDeliveries(runId: string, principal: Principal): ResultDelivery[] | undefined {
    return this.deliveryOwner(runId, principal) ? this.deliveries.list(runId) : undefined;
  }

  retryResultDelivery(runId: string, id: string, principal: Principal, hasContent: (artifact: Artifact) => boolean):
  ResultDelivery | "unavailable" | "artifact_content_unavailable" | undefined {
    return this.db.transaction(() => {
      if (!this.deliveryOwner(runId, principal)) return undefined;
      const run = this.runRecord(runId);
      const delivery = this.deliveries.get(runId, id);
      if (!delivery || delivery.groupId !== run?.groupId) return undefined;
      if (delivery.status === "published") return delivery;
      if (!this.features.enabled("group-chat")) return "unavailable";
      if (delivery.artifactId) {
        const artifact = this.tools.artifact(delivery.artifactId);
        if (!artifact || artifact.groupId !== delivery.groupId || artifact.runId !== runId) return "unavailable";
        if (!hasContent(artifact)) return "artifact_content_unavailable";
        return this.deliverArtifact(delivery, artifact, principal.userId);
      }
      const text = this.tools.delegationPublicReply(run.id) ?? (run.state === "succeeded" ? run.output : null);
      if (!text || !this.authorized(run)) return "unavailable";
      return this.deliverReply(delivery, text);
    });
  }

  private deliveryOwner(runId: string, principal: Principal): boolean {
    const run = this.visibleRun(runId, principal);
    return !!run && this.isRunOwner(runId, principal.userId)
      && this.access.canUse(principal, run.groupId ? "groups" : "bots");
  }

  private deliverArtifact(delivery: ResultDelivery, artifact: Artifact, userId: string): ResultDelivery {
    const reference = artifactReference(artifact);
    const started = performance.now();
    const result = this.deliveries.attempt(delivery, { kind: "artifact", artifact: reference }, () => {
      if (!this.tools.publishArtifact(artifact.id)) throw new Error("Artifact was already published");
      const author = this.access.getUser(userId)!;
      this.addDetailEvent(delivery.runId, "artifact.published", artifact.id);
      this.groups.addEvent(delivery.groupId, {
        type: "group.artifact.published", artifact: { ...artifact, published: true },
      }, new Date().toISOString());
      return this.groups.insert(delivery.groupId, "user", author.id, author.name, "", [], null, null, "artifact", [reference]).id;
    });
    this.traceDelivery(delivery, result, started);
    return result;
  }

  private deliverReply(delivery: ResultDelivery, text: string): ResultDelivery {
    const started = performance.now();
    const result = this.deliveries.attempt(delivery, { kind: "message", text }, () => {
      const bot = this.runBot(delivery.runId);
      if (!bot) throw new Error("Bot profile for this delivery is unavailable");
      const origin = this.messageForRun(delivery.groupId, delivery.runId);
      return this.groups.insert(delivery.groupId, "bot", bot.id, bot.name, text, [], null, delivery.runId, "chat", [], origin?.id).id;
    });
    this.traceDelivery(delivery, result, started);
    return result;
  }

  private traceDelivery(previous: ResultDelivery, current: ResultDelivery, started: number): void {
    if (current.attempts === previous.attempts) return;
    const { runId, id, artifactId, attempts, messageId, status } = current;
    const at = new Date().toISOString();
    const delivery = { id, artifactId, status };
    this.db.prepare("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, '', ?, 'run.delivery_changed', ?)")
      .run(runId, at, JSON.stringify(delivery));
    this.runEventChanged(runId, current.groupId);
    this.groups.addEvent(current.groupId, { type: "group.run.delivery_changed", runId, delivery }, at);
    this.recordRunDiagnostic(runId, { event: "run.delivery", deliveryId: id, deliveryAttempt: attempts, artifactId, messageId, status,
      elapsedMs: Math.round(performance.now() - started), ...(status === "pending" ? { error: "result_delivery_pending" } : {}) });
  }

  isRunOwner(runId: string, userId: string): boolean {
    return !!this.db.get("SELECT 1 FROM runs WHERE id = ? AND owner_id = ?", runId, userId);
  }

  canManageRun(runId: string, userId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM runs WHERE id = ? AND ${subjectManages("runs.owner_id")}`, runId, userId, userId);
  }

  recordHumanDesktopInput(runId: string): void {
    this.db.prepare("UPDATE runs SET desktop_input_started = 1 WHERE id = ? AND desktop_input_started = 0").run(runId);
  }

  canExecute(id: string): boolean {
    const run = this.runRecord(id);
    return !!run && !isTerminal(run.state) && !this.blockedExecution(run) && this.authorized(run);
  }

  disabledRunFeature(id: string) {
    const run = this.runRecord(id);
    return run && this.blockedExecution(run);
  }

  private blockedExecution(run: RunRecord) {
    if (!run.conversationId && this.specialist(run.id) && (!this.features.enabled("subagents") || !this.features.enabled("local-tools"))) return "subagents";
    if (run.originConnectionId && !this.features.enabled("app-connections")) return "app-connections";
    return this.features.destination(run.groupId, run.handoffBotId ?? (run.parentRunId ? run.botId : null));
  }

  disableApplication(appId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.access.disableApplication(appId)) return undefined;
      return this.stopRevokedRuns("application_id", appId);
    });
  }

  removeWorkspaceMember(workspaceId: string, userId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.workspaces.removeMember(workspaceId, userId)) return undefined;
      return this.stopRevokedRuns("owner_id", userId);
    });
  }

  removeGroupMember(groupId: string, kind: MemberKind, memberId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.groups.removeMember(groupId, kind, memberId)) return undefined;
      const jobs = kind === "user"
        ? this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE group_id = ? AND owner_id = ?
          AND state IN ('queued', 'running') AND NOT ${hasHandoffChild} ORDER BY rowid`, groupId, memberId)
        : this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE group_id = ?
          AND state IN ('queued', 'running') AND NOT ${hasHandoffChild}
          AND (bot_id = ? OR handoff_bot_id = ? OR EXISTS (
            SELECT 1 FROM runs parent WHERE parent.id = runs.parent_run_id AND parent.bot_id = ?
          )) ORDER BY rowid`, groupId, memberId, memberId, memberId);
      const drafts = this.db.all<{ id: string }>(`
        SELECT draft.id FROM group_team_tasks team JOIN runs draft ON draft.id = team.draft_id
          JOIN runs coordinator ON coordinator.id = team.coordinator_id
        WHERE draft.state IN ('queued', 'running') AND coordinator.group_id = ?
          AND ((? = 'user' AND coordinator.owner_id = ?)
            OR (? = 'bot' AND (coordinator.bot_id = ? OR draft.bot_id = ?)))`,
        groupId, kind, memberId, kind, memberId, memberId).map(({ id }) => this.getRun(id)!);
      return this.settleRevokedRuns([...drafts, ...jobs]);
    });
  }

  private stopRevokedRuns(column: "owner_id" | "application_id", id: string) {
    const jobs = this.db.all<Run>(`
      SELECT ${runColumns} FROM runs WHERE ${column} = ? AND state IN ('queued', 'running')
      ORDER BY parent_run_id IS NULL, rowid
    `, id);
    return this.settleRevokedRuns(jobs);
  }

  revokeBotShare(botId: string, shareId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      const share = this.workspaces.revokeBotShare(botId, shareId);
      if (!share) return undefined;
      const jobs = this.db.all<Run>(`SELECT ${runColumns} FROM runs WHERE bot_id = ? AND application_id = ? AND owner_id = ?
        AND group_id IS NULL AND state IN ('queued', 'running') AND NOT EXISTS (
          SELECT 1 FROM bots WHERE id = runs.bot_id AND owner_id = runs.owner_id
        ) ORDER BY rowid`, botId, share.applicationId, share.userId);
      return this.settleRevokedRuns(jobs);
    });
  }

  setBotTool(botId: string, name: string, enabled: boolean): { runId: string; pause?: ToolPause }[] {
    return this.db.transaction(() => {
      this.tools.setEnabled(botId, name, enabled);
      if (enabled) return [];
      const jobs = this.db.all<Run>(`
        SELECT ${runColumns} FROM runs WHERE bot_id = ? AND state = 'running' AND NOT ${hasHandoffChild}
        AND EXISTS (
          SELECT 1 FROM tool_calls c WHERE c.run_id = runs.id AND c.attempt = runs.execution_attempt
            AND c.name = ? AND c.status IN ('pending', 'ready', 'executing')
        ) ORDER BY rowid
      `, botId, name);
      return this.settleRevokedRuns(jobs);
    });
  }

  revokeConnection(connectionId: string): { runId: string; pause?: ToolPause }[] {
    return this.db.transaction(() => {
      this.connections.revoke(connectionId);
      return this.stopConnectorRuns(connectionId, null);
    });
  }

  removeConnectionGrant(connectionId: string, grantId: string): { runId: string; pause?: ToolPause }[] | undefined {
    return this.db.transaction(() => {
      if (!this.connections.removeGrant(connectionId, grantId)) return undefined;
      return this.stopConnectorRuns(connectionId, grantId);
    });
  }

  private stopConnectorRuns(connectionId: string, grantId: string | null) {
    const jobs = this.db.all<Run>(`SELECT ${runColumns} FROM runs
      WHERE state IN ('queued', 'running') AND NOT ${hasHandoffChild} AND (
        (? IS NULL AND origin_connection_id = ?) OR EXISTS (
          SELECT 1 FROM tool_calls call JOIN connector_grants grant ON grant.id = call.binding
          WHERE call.run_id = runs.id AND call.attempt = runs.execution_attempt
            AND call.status IN ('pending', 'ready', 'executing')
            AND grant.connection_id = ? AND (? IS NULL OR grant.id = ?)
        )
      ) ORDER BY rowid`, grantId, connectionId, connectionId, grantId, grantId);
    return this.settleRevokedRuns(jobs);
  }

  private settleRevokedRuns(jobs: Run[]) {
    return jobs.map((run) => {
      const pause = this.tools.pause(run.id);
      const uncertain = this.tools.hasExecutingCalls(run.id);
      this.settle(run, uncertain ? "interrupted" : "failed", null,
        uncertain ? "tool_outcome_unknown" : "execution_authorization_revoked", true);
      return { runId: run.id, pause };
    });
  }

  cancelRun(run: Run, expectedAttempt?: number): { run: Run; stopped: { runId: string; pause?: ToolPause }[] } | "attempt_changed" {
    return this.db.transaction(() => {
      const stopped: { runId: string; pause?: ToolPause }[] = [];
      const current = this.getRun(run.id)!;
      if (expectedAttempt !== undefined && expectedAttempt !== (current.attempt ?? 0)) return "attempt_changed";
      if (isTerminal(current.state)) return { run: current, stopped };
      const coordinator = this.groupTeam.task(current.id)?.coordinatorId;
      const root = this.getRun(coordinator ?? current.parentRunId ?? current.id)!;
      const ids = [...this.groupTeam.draftIds(root.id), ...this.subagents(root).map(task => task.id), root.id, ...(root.childRunId ? [root.childRunId] : [])];
      const descendants = this.db.all<{ id: string }>(`
        WITH RECURSIVE descendants(id) AS (
          SELECT child_run_id FROM host_tool_waits WHERE run_id = ? AND child_run_id IS NOT NULL AND cancelled = 0
          UNION
          SELECT w.child_run_id FROM host_tool_waits w JOIN descendants d ON w.run_id = d.id
          WHERE w.child_run_id IS NOT NULL AND w.cancelled = 0
        ) SELECT id FROM descendants
      `, current.id);
      ids.push(...descendants.map(({ id }) => id));
      const uncertain = ids.some((id) => this.tools.hasUnconfirmedSideEffects(id));
      const error = uncertain ? "tool_outcome_unknown" : "cancelled";
      const abort = this.db.prepare(`
        UPDATE runs SET state = 'interrupted', error = ? WHERE id = ? AND state IN ('queued', 'running')
      `);
      for (const id of ids) {
        if (!abort.run(error, id).changes) continue;
        const pause = this.tools.pause(id);
        this.interruptTools(id);
        this.clearRunOutput(id);
        this.addEvent(id, uncertain ? "interrupted" : "cancelled");
        stopped.push({ runId: id, pause });
      }
      return { run: this.getRun(current.id)!, stopped };
    });
  }

  authorizedInputArtifacts(id: string): Artifact[] {
    const run = this.runRecord(id);
    return run ? this.filterInputArtifacts(run, this.tools.inputArtifacts(id)) : [];
  }

  private filterInputArtifacts(run: RunRecord, files: Artifact[]): Artifact[] {
    if (!files.length || !this.authorized(run)) return [];
    return run.groupId ? files.filter((file) => file.groupId === run.groupId && (file.published || (!!file.runId && file.runId === run.parentRunId)))
      : files.filter((file) => this.canReferencePrivateArtifact(file, { userId: run.ownerId, appId: run.appId }));
  }

  inputArtifactContextAvailable(runId: string, ids: readonly string[]): boolean {
    if (!ids.length) return true;
    const authorized = new Set(this.authorizedInputArtifacts(runId).map(({ id }) => id));
    return ids.every((id) => authorized.has(id));
  }

  private canReferencePrivateArtifact(file: Artifact, subject: ApplicationSubject): boolean {
    const { userId, appId } = subject;
    if (appId && this.workspaces.canReadSharedArtifact(file.id, appId, userId)) return true;
    if (file.groupId) return this.access.canUse(subject, "groups") && this.groups.hasMember(file.groupId, "user", userId)
      && (file.published || (!!file.runId && this.isRunOwner(file.runId, userId)));
    if (!file.runId) return this.access.canUse(subject, "bots") && this.ownsUpload(file.id, subject);
    const origin = this.runRecord(file.runId);
    return !!origin && origin.ownerId === userId && (this.ownsBot(origin.botId, userId)
      || (appId === origin.appId && this.hasBotGrant(origin.botId, subject)));
  }

  ownsUpload(id: string, { userId, appId }: ApplicationSubject): boolean {
    const upload = this.tools.uploadOwner(id);
    return !!upload && upload.userId === userId && upload.appId === (appId ?? "");
  }

  saveUpload(storage: ArtifactStore, principal: Principal, key: string, groupId: string | null, name: string, bytes: Uint8Array) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return this.db.transaction(() => {
      const existing = this.tools.uploadReceipt(principal.userId, principal.appId, key);
      if (existing) {
        const file = this.tools.artifact(existing.id);
        if (!file || name !== file.name || groupId !== file.groupId || sha256 !== existing.sha256) return undefined;
        if (!this.tools.readContent(storage, file)) storage.put(file.id, bytes);
        return { file, created: false };
      }
      const file: Artifact = { id: randomUUID(), runId: null, groupId, name, mediaType: uploadMediaType(name, bytes),
        size: bytes.byteLength, createdAt: new Date().toISOString(), published: false };
      storage.put(file.id, bytes);
      this.tools.recordUpload({ ...file, sha256 }, principal.userId, principal.appId, key);
      return { file, created: true };
    });
  }

  handoffTargets(id: string): { assigned: boolean; bots: Pick<Bot, "id" | "name">[] } | undefined {
    const run = this.runRecord(id);
    if (!run?.groupId || run.state !== "running" || run.parentRunId || !this.features.enabled("bot-handoff") || !this.authorized(run)
      || this.db.get("SELECT 1 FROM runs WHERE parent_run_id = ?", id)) return undefined;
    if (!run.handoffBotId && (run.triggerSource || !this.access.isHuman(run.ownerId))) return undefined;
    const subject = { userId: run.ownerId, appId: run.appId };
    const groupId = run.groupId;
    const alreadyAssigned = new Set(run.handoffBotId || !run.originMessageId ? [] : this.db.all<{ id: string }>(
      "SELECT bot_id AS id FROM runs WHERE origin_message_id = ? AND parent_run_id IS NULL", run.originMessageId).map(({ id }) => id));
    const bots = this.groups.members(groupId).filter(({ kind, id: targetId }) =>
      kind === "bot" && targetId !== run.botId && !alreadyAssigned.has(targetId) && (!run.handoffBotId || targetId === run.handoffBotId)
      && this.handoffAllowed(subject, groupId, run.botId, targetId));
    return { assigned: !!run.handoffBotId, bots: bots.map(({ id, name }) => ({ id, name })) };
  }

  completeDelegation(id: string, callId: string, delegation: Delegation): boolean {
    return this.db.transaction(() => {
      const run = this.runRecord(id);
      const available = run && this.handoffTargets(id)?.bots.some(({ id: targetId }) => targetId === delegation.botId);
      const allowedFiles = available ? new Set([...this.tools.artifacts(id, true), ...this.authorizedInputArtifacts(id)].map(({ id }) => id)) : new Set<string>();
      if (!run?.groupId || !available || delegation.artifactIds.some((file) => !allowedFiles.has(file))) {
        this.tools.finishCall(callId, "failed", "Delegation target or selected artifact is unavailable to this task.");
        return false;
      }
      if (!this.tools.finishCall(callId, "complete", "Delegation accepted.")) return false;
      if (!run.handoffBotId && delegation.publicReply) {
        this.deliverReply(this.deliveries.prepare(id, run.groupId, null), delegation.publicReply);
      }
      this.startHandoff(run, delegation);
      this.interruptTools(id);
      return true;
    });
  }

  retryHandoff(runId: string, key: string, principal: Principal, expectedAttempt?: number): { run: Run; created: boolean } | "unavailable" | undefined {
    return this.db.transaction(() => {
      const child = this.runRecord(runId);
      if (!child || child.ownerId !== principal.userId || !this.visibleRun(runId, principal)) return undefined;
      if (this.db.get("SELECT 1 FROM handoff_retries WHERE run_id = ? AND request_key = ?", runId, key)) {
        return { run: this.getRun(runId)!, created: false };
      }
      const attempt = child.attempt ?? 0;
      if (expectedAttempt !== undefined && expectedAttempt !== attempt) {
        return expectedAttempt < attempt ? { run: this.getRun(runId)!, created: false } : "unavailable";
      }
      const parent = this.handoffRetryParent(child);
      if (!parent) return "unavailable";
      this.db.prepare("INSERT INTO handoff_retries VALUES (?, ?)").run(runId, key);
      const restart = this.db.prepare(`UPDATE runs SET state = ?, error = NULL, output = NULL, desktop_revision = NULL,
        execution_attempt = execution_attempt + 1 WHERE id = ?`);
      restart.run("running", parent.id);
      restart.run("queued", runId);
      this.addEvent(parent.id, "waiting_child");
      this.addEvent(runId, "queued");
      return { run: this.getRun(runId)!, created: true };
    });
  }

  private mayRetryHandoff(run: SummaryRow, principal: Principal): boolean {
    if ((run.state !== "failed" && run.state !== "interrupted") || run.ownerId !== principal.userId) return false;
    const child = this.runRecord(run.id);
    return !!child && !!this.handoffRetryParent(child);
  }

  private handoffRetryParent(child: RunRecord): RunRecord | undefined {
    const interruptedByHost = child.state === "interrupted" &&
      (child.error === "host_restarted" || child.error === "worker_disconnected" || child.error === "worker_timeout");
    if (!child.parentRunId || (child.state !== "failed" && !interruptedByHost) || this.blockedExecution(child)
      || !this.authorized(child) || child.desktopInputStarted || this.tools.hasNonReplayableCalls(child.id)) return undefined;
    const parent = this.runRecord(child.parentRunId);
    if (parent?.state !== child.state || this.blockedExecution(parent) || !this.authorized(parent)) return undefined;
    // A plain execution failure can be retried while the old continuation is discarded.
    // Claiming the retry still requires the child's previous lease to be released.
    if (child.error !== "execution_failed"
      && this.db.get("SELECT 1 FROM run_leases WHERE run_id IN (?, ?)", child.id, parent.id)) return undefined;
    return parent;
  }

  private mayRetryAutomation(run: Pick<Run, "id" | "state" | "triggerSource">, principal: Principal): boolean {
    if (!run.triggerSource || (run.state !== "failed" && run.state !== "interrupted")
      || !this.automationRecoveryScope(run.triggerSource, principal) || !this.canManageRun(run.id, principal.userId)) return false;
    const record = this.runRecord(run.id);
    return !!record && this.automationRetryAvailable(record);
  }

  private automationRecoveryScope(source: AutomationSource, principal: Principal): boolean {
    return principal.scopes.includes("bots") && (source !== "composio" || principal.scopes.includes("connections"));
  }

  private automationRetryAvailable(run: RunRecord): boolean {
    // Ordinary failures discard a specific continuation. Claiming the retry still waits for the old lease.
    return !!run.triggerSource && (run.state === "failed" || run.state === "interrupted")
      && !run.parentRunId && !run.childRunId && !run.desktopInputStarted && run.error !== "tool_outcome_unknown"
      && this.features.enabled(automationFeature[run.triggerSource])
      && this.authorized(run) && this.canConfigureAutomation({ userId: run.ownerId, appId: run.appId }, run.botId, run)
      && !this.tools.hasNonReplayableCalls(run.id)
      && (run.error === "execution_failed" || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ?", run.id));
  }

  retryAutomation(runId: string, key: string, principal: Principal, expectedAttempt?: number): { run: Run; created: boolean } | "unavailable" | undefined {
    return this.db.transaction(() => {
      const run = this.runRecord(runId);
      if (!run?.triggerSource || !this.automationRecoveryScope(run.triggerSource, principal)
        || !this.canManageRun(runId, principal.userId) || !this.visibleRun(runId, principal)) return undefined;
      if (this.db.get("SELECT 1 FROM automation_retries WHERE run_id = ? AND request_key = ?", runId, key)) {
        return { run: this.getRun(runId)!, created: false };
      }
      const attempt = run.attempt ?? 0;
      if (expectedAttempt !== undefined && expectedAttempt !== attempt) {
        return expectedAttempt < attempt ? { run: this.getRun(runId)!, created: false } : "unavailable";
      }
      if (!this.automationRetryAvailable(run)) return "unavailable";
      this.db.prepare("INSERT INTO automation_retries VALUES (?, ?)").run(runId, key);
      this.db.prepare(`UPDATE runs SET state = 'queued', output = NULL, error = NULL, desktop_revision = NULL,
        execution_attempt = execution_attempt + 1 WHERE id = ?`).run(runId);
      this.addEvent(runId, "queued");
      return { run: this.getRun(runId)!, created: true };
    });
  }

  private startHandoff(run: RunRecord, delegation: Omit<Delegation, "instruction"> & { instruction?: string }): void {
    this.insertRun({
      groupId: run.groupId, originMessageId: run.originMessageId, originConnectionId: run.originConnectionId,
      botId: delegation.botId, input: run.input, parentRunId: run.id, key: `handoff:${run.id}`,
      handoffText: delegation.summary, handoffInstruction: delegation.instruction, artifactIds: delegation.artifactIds,
      triggerSource: run.triggerSource, triggerName: run.triggerName,
      principal: { userId: run.ownerId, appId: run.appId },
    });
    this.clearRunOutput(run.id);
    this.addEvent(run.id, "waiting_child");
  }

  executionContext(id: string): Pick<ExecutionRequest, "handoff" | "inputArtifacts" | "quotedMessage" | "teamDrafts">
    & { delegatedInput?: string; missingInputArtifacts?: true } {
    const run = this.runRecord(id);
    if (!run) return {};
    const files = this.tools.inputArtifacts(id);
    const artifacts = this.filterInputArtifacts(run, files).map(artifactReference);
    if (artifacts.length !== files.length) return { missingInputArtifacts: true };
    const inputs: Pick<ExecutionRequest, "inputArtifacts" | "teamDrafts"> = artifacts.length ? { inputArtifacts: artifacts } : {};
    const drafts = this.groupTeam.drafts(id, (draftId) => {
      const draft = this.runRecord(draftId);
      return !!draft && this.authorized(draft);
    });
    if (drafts.length) inputs.teamDrafts = drafts;
    if (run.parentRunId && run.handoffText !== null) {
      const parent = this.getRun(run.parentRunId)!;
      return { ...inputs, handoff: { fromBotId: parent.botId, output: run.handoffText },
        ...(run.handoffInstruction ? { delegatedInput: run.handoffInstruction } : {}) };
    }
    if (!run.originMessageId) return inputs;
    const conversationId = run.groupId ?? run.conversationId;
    const quotedMessage = conversationId && this.conversations.quotedMessage(conversationId, run.originMessageId);
    return quotedMessage ? { ...inputs, quotedMessage } : inputs;
  }

  finish(id: string, state: "succeeded" | "failed" | "interrupted", output: string | null, error: string | null,
         options?: { memoryCommand?: boolean; failureStage?: RunFailureStage; releaseLeaseId?: string }): void {
    this.db.transaction(() => {
      const run = this.runRecord(id);
      if (run?.state !== "running" && run?.state !== "waiting_user" && run?.state !== "waiting_computer") return;
      if (options?.releaseLeaseId && !this.db.prepare("DELETE FROM run_leases WHERE run_id = ? AND id = ?")
        .run(id, options.releaseLeaseId).changes) return;
      if (!this.authorized(run)) {
        this.settle(run, "failed", null, "execution_authorization_revoked");
        return;
      }
      if (options?.memoryCommand) this.db.prepare("UPDATE runs SET memory_command = 1 WHERE id = ?").run(id);
      this.conclude(run, state, output, error, options?.failureStage);
    });
  }

  private reviewTeamDraft(run: RunRecord, output: string) {
    const task = this.groupTeam.task(run.id);
    const planner = this.policies.teamPlanner;
    if (!task || !planner) return;
    let review: ReturnType<NonNullable<GroupTeamPlanner["review"]>>;
    try {
      review = planner.review?.({ botId: run.botId, instruction: run.input, output, revision: task.revision })
        ?? { action: "accept" };
    } catch { review = { action: "reject" }; }
    if (review.action === "accept") this.groupTeam.decide(run.id, "accepted");
    else if (review.action === "revise" && task.revision === 0 && typeof review.instruction === "string"
      && review.instruction.trim() && review.instruction.length <= 12_000) {
      const next = this.insertRun({
        botId: run.botId, input: review.instruction, key: `team-revision:${run.id}`,
        principal: { userId: run.ownerId, appId: run.appId },
      });
      this.groupTeam.record(task.coordinatorId, next.id, planner, JSON.parse(task.tools) as string[], 1);
      this.groupTeam.decide(run.id, "superseded");
    } else this.groupTeam.decide(run.id, "rejected");
  }

  private conclude(run: RunRecord, state: "succeeded" | "failed" | "interrupted", output: string | null, error: string | null,
                   stage?: RunFailureStage): void {
    if (state === "succeeded" && output && !run.groupId) this.reviewTeamDraft(run, output);
    if (state === "succeeded" && output && run.groupId && run.handoffBotId) {
      if (!this.groups.hasMember(run.groupId, "bot", run.handoffBotId)) {
        this.settle(run, "failed", null, "handoff_bot_unavailable");
        return;
      }
      if (!this.handoffAllowed({ userId: run.ownerId, appId: run.appId }, run.groupId, run.botId, run.handoffBotId)) {
        this.settle(run, "failed", null, "handoff_policy_denied");
        return;
      }
      if (this.tools.attemptedDelegation(run.id)) {
        this.settle(run, "failed", null, "handoff_invalid");
        return;
      }
      this.startHandoff(run, { botId: run.handoffBotId, artifactIds: [],
        summary: output.length > 12_000 ? output.slice(0, 11_970).toWellFormed() + "\n[Handoff output shortened]" : output });
      if (this.tools.pause(run.id)) this.interruptTools(run.id);
      return;
    }
    this.settle(run, state, output, error, false, stage);
    if (state === "succeeded" && output && run.groupId) {
      const delivery = this.deliveries.prepare(run.id, run.groupId, null);
      if (this.features.enabled("group-chat")) this.deliverReply(delivery, output);
    }
    if (state === "succeeded" && output && !run.groupId) {
      const bot = this.runBot(run.id);
      if (bot && run.conversationId) this.conversations.insert({ conversationId: run.conversationId, authorKind: "bot", authorId: bot.id,
        authorName: bot.name, text: output, runId: run.id, artifacts: this.tools.artifacts(run.id, true).map(artifactReference) });
      const captureImplementation = this.memoryCaptureImplementation;
      const captureSource = captureImplementation && this.memoryCaptureSource(run.id);
      if (captureImplementation && captureSource && eligibleStatements(captureSource.message).length) {
        const job = this.db.prepare("INSERT OR IGNORE INTO memory_capture_jobs (run_id, implementation, available_at) VALUES (?, ?, ?)")
          .run(run.id, captureImplementation, Date.now());
        if (job.changes) this.db.eventChanged("memory-capture");
      }
    }
  }

  memoryCaptureEnabled(botId: string): boolean {
    return !!this.db.get("SELECT 1 FROM bot_memory_capture WHERE bot_id = ?", botId);
  }

  setMemoryCapture(botId: string, enabled: boolean): void {
    this.db.transaction(() => {
      if (enabled) this.db.prepare("INSERT OR IGNORE INTO bot_memory_capture VALUES (?)").run(botId);
      else {
        this.db.prepare("DELETE FROM bot_memory_capture WHERE bot_id = ?").run(botId);
        this.db.prepare("DELETE FROM memory_capture_jobs WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ?)").run(botId);
      }
    });
  }

  configureMemoryCapture(implementation: ContextStrategy): void {
    this.memoryCaptureImplementation = JSON.stringify([implementation.id, implementation.version]);
  }

  claimMemoryCapture(): MemoryCaptureJob | undefined {
    if (!this.memoryCaptureImplementation) return undefined;
    const now = Date.now();
    return this.db.get<MemoryCaptureJob>(`
      UPDATE memory_capture_jobs SET lease = ?, attempts = attempts + 1, available_at = ?
      WHERE run_id = (
        SELECT candidate.run_id FROM memory_capture_jobs candidate JOIN runs run ON run.id = candidate.run_id
        WHERE candidate.implementation = ? AND candidate.available_at <= ? AND NOT EXISTS (
          SELECT 1 FROM memory_capture_jobs active JOIN runs owner ON owner.id = active.run_id
          WHERE owner.bot_id = run.bot_id AND active.lease IS NOT NULL AND active.available_at > ?
        )
        ORDER BY candidate.available_at, candidate.rowid LIMIT 1
      )
      RETURNING run_id AS runId, lease, attempts
    `, randomUUID(), now + 45_000, this.memoryCaptureImplementation, now, now);
  }

  memoryCaptureSource(runId: string) {
    const run = this.runRecord(runId);
    const hosted = this.hostExecutionRequest(runId);
    if (!run || run.state !== "succeeded" || (!hosted && (!run.conversationId || !run.originMessageId)) || run.groupId
      || !this.memoryCaptureEnabled(run.botId)
      || run.triggerSource || (!hosted && !this.access.isHuman(run.ownerId))
      || !this.ownsBot(run.botId, run.ownerId) || !this.authorized(run)) return undefined;
    if (this.db.get("SELECT 1 FROM runs WHERE id = ? AND memory_command = 1", runId)) return undefined;
    if (hosted) return { botId: run.botId, userId: run.ownerId, message: hosted.input };
    if (!run.conversationId || !run.originMessageId) return undefined;
    const message = this.conversations.message(run.conversationId, run.originMessageId);
    if (message?.authorKind !== "user" || message.authorId !== run.ownerId || message.artifacts?.length || message.replyTo) return undefined;
    return { botId: run.botId, userId: run.ownerId, message: message.text };
  }

  finishMemoryCapture(job: MemoryCaptureJob, retryAfter?: number): void {
    if (retryAfter !== undefined) {
      this.db.prepare("UPDATE memory_capture_jobs SET lease = NULL, available_at = ? WHERE run_id = ? AND lease = ?")
        .run(Date.now() + retryAfter, job.runId, job.lease);
    } else {
      this.db.prepare("DELETE FROM memory_capture_jobs WHERE run_id = ? AND lease = ?").run(job.runId, job.lease);
    }
  }

  ownsMemoryCapture(job: MemoryCaptureJob): boolean {
    return !!this.db.get("SELECT 1 FROM memory_capture_jobs WHERE run_id = ? AND lease = ? AND implementation = ?",
      job.runId, job.lease, this.memoryCaptureImplementation ?? "");
  }

  interruptStaleRuns(persistentAgent = false,
                     continuationAvailable?: (run: Run, pause: ToolPause, snapshot: NativeAgentSnapshot) => ContinuationCompatibility,
                     onAbandonedExecution?: (runId: string, executionId: string, workerId?: string) => void): void {
    const abandoned = this.db.transaction(() => {
      const abandoned: { runId: string; executionId: string; workerId: string | null }[] = [];
      const stale = this.db.all<RunRecord>(`
        SELECT ${runColumns}, ${executionColumns} FROM runs WHERE state = 'running'
        AND NOT ${hasHandoffChild}
      `);
      for (const run of stale) {
        const lease = this.db.get<{ id: string; workerId: string | null; undispatched: number }>(`
          SELECT l.id, l.worker_id AS workerId, u.lease_id IS NOT NULL AS undispatched
          FROM run_leases l LEFT JOIN undispatched_run_leases u ON u.lease_id = l.id WHERE l.run_id = ?
        `, run.id);
        const interrupt = (code: string) => {
          this.settle(run, "interrupted", null, code);
          if (lease && !lease.undispatched) abandoned.push({ runId: run.id, executionId: lease.id, workerId: lease.workerId });
        };
        const output = lease && this.authorized(run) ? this.agentState.completedReply(run, lease.id) : undefined;
        const disabled = this.blockedExecution(run);
        if (output && (!disabled || !run.handoffBotId)) { this.conclude(run, "succeeded", output, null); continue; }
        if (this.tools.hasExecutingCalls(run.id)) { interrupt("tool_outcome_unknown"); continue; }
        if (disabled) { interrupt(disabledRunCode(disabled)); continue; }
        const pause = this.tools.pause(run.id);
        const snapshot = persistentAgent && pause?.nativeExecutionId ? this.nativeAgentSnapshot(run) : undefined;
        if (snapshot && pause?.nativeExecutionId && pause.expiresAt > Date.now() && this.authorized(run)
          && this.agentState.hasPause(run, pause.nativeExecutionId)) {
          const compatible = continuationAvailable?.(run, pause, snapshot) ?? true;
          if (compatible === true) continue;
          interrupt(compatible || "continuation_unavailable");
          continue;
        }
        if (!pause && lease?.undispatched) {
          this.requeueClaim(run.id, lease.id);
          continue;
        }
        interrupt("host_restarted");
      }
      if (!this.features.enabled("bot-handoff") || !this.features.enabled("app-connections")) {
        const queued = this.db.all<RunRecord>(`SELECT ${runColumns}, ${executionColumns} FROM runs
          WHERE state = 'queued' AND (group_id IS NOT NULL OR origin_connection_id IS NOT NULL)`);
        for (const run of queued) {
          const disabled = this.blockedExecution(run);
          if (disabled) this.settle(run, "interrupted", null, disabledRunCode(disabled), true);
        }
      }
      this.db.prepare("DELETE FROM run_leases").run();
      return abandoned;
    });
    for (const { runId, executionId, workerId } of abandoned) onAbandonedExecution?.(runId, executionId, workerId ?? undefined);
  }

  private runRecord(id: string): RunRecord | undefined {
    return this.db.get(`SELECT ${runColumns}, ${executionColumns} FROM runs WHERE id = ?`, id);
  }

  private authorized(run: RunRecord): boolean {
    const specialist = !run.conversationId && this.specialist(run.id);
    if (specialist) {
      const root = this.runRecord(specialist.rootId);
      if (!root || root.ownerId !== run.ownerId || root.appId !== run.appId || root.botId !== run.botId
        || (root.attempt ?? 0) !== specialist.attempt || (!isTerminal(run.state) && isTerminal(root.state))
        || !this.authorized(root)) return false;
    }
    const subject = { userId: run.ownerId, appId: run.appId };
    if (!this.access.canUse(subject, run.groupId ? "groups" : "bots")) return false;
    const hosted = this.db.get<{ id: string; version: string; route: string | null; routeVersion: string | null; modelScope: string | null;
      catalogId: string | null; catalogVersion: string | null; submitted: number }>(`
      SELECT profile_id AS id, profile_version AS version, json_extract(request, '$.modelRoute') AS route,
        route_version AS routeVersion, json_type(request, '$.model') AS modelScope, json_extract(request, '$.toolCatalog.id') AS catalogId,
        json_extract(request, '$.toolCatalog.version') AS catalogVersion, submitted_tool_catalog IS NOT NULL AS submitted
        FROM host_executions WHERE run_id = ?
    `, run.id);
    if (hosted) {
      const profile = this.hostProfile(subject);
      if (profile?.id !== hosted.id || profile.version !== hosted.version || profile.botId !== run.botId) return false;
      if (hosted.route !== null) {
        const route = profile.modelRoutes?.find(({ id }) => id === hosted.route);
        if (!route || route.version !== hosted.routeVersion || (route.mode === "execution") !== (hosted.modelScope === "object")) return false;
      }
      const catalogs = hosted.submitted ? profile.submittedToolCatalogs : profile.toolCatalogs;
      if (hosted.catalogId !== null && !catalogs?.some(({ id, version }) =>
        id === hosted.catalogId && version === hosted.catalogVersion)) return false;
      if (!isTerminal(run.state)) {
        const upstream = this.db.get<{ runId: string; expiresAt: number; cancelled: number }>(`
          SELECT run_id AS runId, expires_at AS expiresAt, cancelled FROM host_tool_waits WHERE child_run_id = ?
        `, run.id);
        if (upstream) {
          const parent = this.runRecord(upstream.runId);
          if (!parent || isTerminal(parent.state) || upstream.cancelled || upstream.expiresAt <= Date.now() || !this.authorized(parent)) return false;
        }
      }
    }
    if (run.originConnectionId && (this.connections.account(run.originConnectionId)?.status !== "active"
      || !this.access.canUse(subject, "connections"))) return false;
    const draft = !run.groupId ? this.groupTeam.task(run.id) : undefined;
    if (draft) {
      const root = this.runRecord(draft.coordinatorId);
      const planner = this.policies.teamPlanner;
      if (!root?.groupId || planner?.id !== draft.policyId || planner.version !== draft.policyVersion
        || !this.authorized(root) || !this.groups.hasMember(root.groupId, "bot", run.botId)
        || !this.handoffAllowed(subject, root.groupId, root.botId, run.botId)) return false;
    }
    if (!run.groupId) return this.hasBotGrant(run.botId, subject)
      && (!run.conversationId || this.getConversation(run.conversationId, run.ownerId, run.appId)?.botId === run.botId);
    if (run.parentRunId && this.policies.handoffPolicy) {
      const parent = this.db.get<{ botId: string }>("SELECT bot_id AS botId FROM runs WHERE id = ?", run.parentRunId);
      if (!parent || !this.handoffAllowed(subject, run.groupId, parent.botId, run.botId)) return false;
    }
    return this.groups.hasMember(run.groupId, "bot", run.botId)
      && this.groups.hasMember(run.groupId, "user", run.ownerId);
  }

  private settle(run: Run, state: "succeeded" | "failed" | "interrupted", output: string | null, error: string | null,
                 allowQueued = false, stage?: RunFailureStage): void {
    const update = this.db.prepare(`UPDATE runs SET state = ?, output = ?, error = ? WHERE id = ?
      AND (state = 'running' OR (? AND state = 'queued'))`);
    if (update.run(state, output, error, run.id, Number(allowQueued)).changes) {
      if (this.tools.pause(run.id)) this.interruptTools(run.id);
      this.clearRunOutput(run.id);
      this.addEvent(run.id, state, false, stage);
    }
    if (run.parentRunId && update.run(state, output, error, run.parentRunId, 0).changes) this.addEvent(run.parentRunId, state, false, stage);
  }

  historyBefore(run: Run): ContextSource[] {
    const specialist = !run.conversationId && this.specialist(run.id);
    if (specialist) return specialist.mode === "fork" ? this.privateHistoryBefore(this.getRun(specialist.rootId)!) : [];
    const hosted = this.hostExecutionRequest(run.id);
    if (hosted) return hosted.context.history.map(({ id, input, output }) => ({ kind: "turn", id, value: { input, output } }));
    if (run.groupId) {
      const record = this.runRecord(run.id);
      if (!record?.originMessageId || run.parentRunId) return [];
      return this.groups.before(run.groupId, record.originMessageId).reverse().map(agentGroupMessage).map(({ id, authorKind, authorName, text }) => ({
        kind: "group_message", id, value: { authorKind, authorName, text },
      }));
    }
    return this.privateHistoryBefore(run);
  }

  rollingHistoryBefore(run: Run, strategy: ContextStrategy): { history: ContextSource[]; previous?: ContextSummary } {
    const recent = this.historyBefore(run);
    if (!run.conversationId || run.groupId) return { history: recent };
    const row = this.db.get<{ snapshot: string }>(`
      SELECT c.snapshot FROM runs current JOIN runs r ON r.conversation_id = current.conversation_id
      JOIN context_snapshots c ON c.run_id = r.id
      WHERE current.id = ? AND r.bot_id = current.bot_id AND r.owner_id = current.owner_id
      AND r.application_id IS current.application_id AND r.rowid < current.rowid AND r.state = 'succeeded'
      AND r.model IS current.model
      AND c.attempt = r.execution_attempt
      AND json_extract(c.snapshot, '$.strategy.id') = ? AND json_extract(c.snapshot, '$.strategy.version') = ?
      AND json_extract(c.snapshot, '$.fragments[0].kind') = 'summary'
      ORDER BY r.rowid DESC, c.rowid DESC LIMIT 1
    `, run.id, strategy.id, strategy.version);
    if (!row) return { history: recent };
    const previous = (JSON.parse(row.snapshot) as ContextSnapshot).fragments[0] as ContextSummary;
    if (!previous.sourceIds.length || previous.sourceIds.length > maxRollingSummarySources) return { history: recent };
    const history = this.privateHistoryBefore(run, [...new Set([...previous.sourceIds, ...recent.map(({ id }) => id)])]);
    // A carry is usable only while every original source belongs to the authorized slice.
    if (!previous.sourceIds.every((id, index) => history[index]?.id === id)) return { history };
    return { history, previous };
  }

  previousTurns(runId: string, filter: { query: string } | { id: string }) {
    const scope = this.toolScope(runId);
    if (!scope?.conversationId || scope.groupId || scope.triggerSource || scope.hostExecution) return [];
    const detail = "id" in filter;
    const value = (detail ? filter.id : filter.query).trim();
    if (!value || value.length > 256) return [];
    const rows = this.db.all<Turn & { id: string }>(`
      SELECT r.id, request.text AS input, r.output FROM runs r JOIN messages request ON request.id = r.origin_message_id
      WHERE r.owner_id = ? AND r.application_id IS ? AND r.bot_id = ? AND r.conversation_id <> ?
        AND r.group_id IS NULL AND r.trigger_source IS NULL AND r.state = 'succeeded' AND r.output IS NOT NULL
        AND r.memory_command = 0 AND r.rowid < (SELECT rowid FROM runs WHERE id = ?)
        AND ${detail ? "r.id = ?" : "instr(lower(request.text || char(10) || r.output), lower(?)) > 0"}
      ORDER BY r.rowid DESC LIMIT 5`, scope.userId, scope.appId, scope.botId, scope.conversationId, runId, value);
    function excerpt(text: string) {
      if (detail) return text.slice(0, 4000);
      const start = Math.max(0, text.toLowerCase().indexOf(value.toLowerCase()) - 80);
      return text.slice(start, start + 320);
    }
    return rows.map(({ id, input, output }) => ({ id, input: excerpt(input), output: excerpt(output) }));
  }

  private privateHistoryBefore(run: Run, sourceIds?: readonly string[]): ContextSource[] {
    if (!run.conversationId || sourceIds?.length === 0) return [];
    // Recover saved sources within the same conversation even if newer completed turns changed the recent window.
    const selection = sourceIds ? "AND r.id IN (SELECT value FROM json_each(?))" : "";
    const limit = sourceIds ? "" : "LIMIT 32";
    return this.db.all<Turn & { id: string }>(`
      SELECT r.id, request.text AS input, COALESCE(reply.text, r.output) AS output
      FROM runs r JOIN messages request ON request.id = r.origin_message_id LEFT JOIN messages reply ON reply.run_id = r.id
      WHERE r.conversation_id = ? AND r.bot_id = ? AND r.state = 'succeeded' AND r.output IS NOT NULL AND r.memory_command = 0
      AND r.rowid < (SELECT rowid FROM runs WHERE id = ?) ${selection} ORDER BY r.rowid DESC ${limit}
    `, run.conversationId, run.botId, run.id, ...(sourceIds ? [JSON.stringify(sourceIds)] : []))
      .reverse().map(({ id, input, output }) => ({ kind: "turn", id, value: { input, output } }));
  }

  saveRunContext(claim: ClaimedRun, snapshot: ContextSnapshot): boolean {
    return this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      if (!run || run.state !== "running" || !this.authorized(run)
        || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", claim.id, claim.leaseId)) return false;
      this.db.prepare("INSERT INTO context_snapshots VALUES (?, ?, ?, ?, ?)")
        .run(claim.leaseId, claim.id, run.attempt ?? 0, new Date().toISOString(), JSON.stringify(snapshot));
      return true;
    });
  }

  private steerableOwnedRun(runId: string, principal: Principal): RunRecord | undefined {
    const run = this.runRecord(runId);
    if (!run || run.ownerId !== principal.userId || run.appId !== principal.appId
      || !this.access.isHuman(principal.userId) || !this.visibleRun(runId, principal) || !this.authorized(run)) return;
    return run;
  }

  canSubmitSteering(runId: string, principal: Principal): boolean {
    const run = this.steerableOwnedRun(runId, principal);
    return !!run && (openForSteering(run.state) || !!this.waitingSpecialist(run.id));
  }

  submitSteering(runId: string, principal: Principal, expectedAttempt: number | undefined, key: string, text: string, available: () => boolean) {
    return this.db.transaction(() => {
      const run = this.steerableOwnedRun(runId, principal);
      if (!run) return;
      const wait = this.waitingSpecialist(run.id);
      const result = this.steering.submit(wait ? { ...run, state: "running" } : run, expectedAttempt, key, text, available());
      if (wait && typeof result !== "string" && !result.replayed) this.resolveSpecialistWait(wait.id, true);
      return result;
    });
  }

  steerConversation(id: string, group: boolean, principal: Principal, key: string, text: string, mentions: string[],
                    canSteer: (run: Run) => boolean): { dispatch: MessageDispatch; replayed: boolean } | string | undefined {
    if (!this.access.isHuman(principal.userId) || mentions.length > 1) return undefined;
    return this.db.transaction(() => {
      const requestKey = "\x01chat:" + key;
      const existing = this.conversations.messageForKey(id, principal.userId, key);
      if (existing) {
        const previous = this.db.get<{ id: string }>(`SELECT runs.id FROM runs JOIN run_steering s ON s.run_id = runs.id
          WHERE runs.conversation_id = ? AND runs.owner_id = ? AND runs.application_id IS ? AND s.request_key = ?`,
        id, principal.userId, principal.appId, requestKey);
        const run = previous && this.steerableOwnedRun(previous.id, principal);
        if (!run) return undefined;
        if (existing.text !== text || JSON.stringify(existing.mentionedBotIds) !== JSON.stringify(mentions)) return "idempotency_conflict";
        const replay = this.steering.submit(run, undefined, requestKey, text, false);
        if (typeof replay === "string") return replay;
        return { dispatch: { message: existing, runs: [], steering: replay.receipt }, replayed: true };
      }
      const target = mentions[0] ?? null;
      const candidates = this.db.all<Run>(`SELECT ${runColumns} FROM runs
        WHERE conversation_id = ? AND owner_id = ? AND application_id IS ? AND state IN ('queued', 'running')
        AND trigger_source IS NULL AND (? IS NULL OR bot_id = ?)
        ORDER BY state = 'running' DESC, queue_order DESC`, id, principal.userId, principal.appId, target, target);
      const run = candidates.find((candidate) => (candidate.state === "queued" || openForSteering(candidate.state) || !!this.waitingSpecialist(candidate.id))
        && this.steerableOwnedRun(candidate.id, principal) && canSteer(candidate));
      if (!run) return undefined;
      if (text.length > 2_000) return "invalid_steering";
      const wait = this.waitingSpecialist(run.id);
      const result = this.steering.submit(wait ? { ...run, state: "running" } : run, run.attempt, requestKey, text, true, true);
      if (wait && typeof result !== "string" && !result.replayed) this.resolveSpecialistWait(wait.id, true);
      if (typeof result === "string") return result;
      const author = this.access.getUser(principal.userId)!;
      const message = group
        ? conversationMessage(this.groups.insert(id, "user", author.id, author.name, text, mentions, key, null))
        : this.conversations.insert({ conversationId: id, authorKind: "user", authorId: author.id, authorName: author.name, text, key,
          replyToMessageId: this.messageForRun(id, run.id)?.id });
      return { dispatch: { message, runs: [], steering: result.receipt }, replayed: false };
    });
  }

  listSteering(runId: string, principal: Principal, attempt?: number) {
    const run = this.steerableOwnedRun(runId, principal);
    return run && this.steering.list(run, attempt ?? run.attempt ?? 0);
  }

  usageForRun(id: string, principal: Principal, attempt?: number) {
    const run = this.runRecord(id);
    if (!run || (run.groupId && !this.features.enabled("group-chat"))
      || run.ownerId !== principal.userId || run.appId !== principal.appId || !this.visibleRun(id, principal)) return;
    return this.modelUsage.forRun(id, attempt);
  }

  usageForOwner(principal: Principal, from: number, to: number, botId?: string, groupBy?: UsageDimension) {
    return this.modelUsage.forOwner(principal.userId, principal.appId, from, to, botId, groupBy, {
      where: `${visibleRunFilter} AND (? OR runs.group_id IS NULL)`,
      bindings: [...visibility(principal), Number(this.features.enabled("group-chat"))],
    });
  }

  modelBudgetDenied(claim: ClaimedRun): boolean {
    return this.modelUsage.denied(claim.id, claim.leaseId);
  }

  helperBudgetOperation(target: { claim: ClaimedRun } | { job: MemoryCaptureJob }, body: unknown): unknown {
    return this.db.transaction(() => {
      const run = this.runRecord("claim" in target ? target.claim.id : target.job.runId);
      if (!run || !isWorkerMessage("HostRequest", body) || (body.operation !== "admit" && body.operation !== "report")) return undefined;
      if ("claim" in target) {
        if (run.state !== "running" || !this.authorized(run)
          || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", run.id, target.claim.leaseId)) return undefined;
        return this.applyModelBudget(run, target.claim.leaseId, "context_compaction", body);
      }
      if (!this.ownsMemoryCapture(target.job) || !this.memoryCaptureSource(run.id)) return undefined;
      return this.applyModelBudget(run, target.job.lease, "memory_capture", body);
    });
  }

  private applyModelBudget(run: RunRecord, executionId: string, purpose: ModelCallPurpose,
                           body: Extract<AgentHostRequest, { operation: "admit" | "report" }>): boolean | null {
    if (body.operation === "report") return this.modelUsage.report(run.id, executionId, body.modelCallId, body.usage);
    const auxiliary = body.auxiliary === "reply_opening";
    if (auxiliary && purpose !== "agent") return false;
    return this.modelUsage.admit({ runId: run.id, attempt: run.attempt ?? 0, botId: run.botId,
      userId: run.ownerId, appId: run.appId, modelId: this.runModel(run.id)?.id ?? null, purpose,
      automated: !!run.triggerSource || !!run.parentRunId || purpose === "memory_capture",
    }, executionId, body.modelCallId, Date.now(), auxiliary, this.hostExecutionRequest(run.id)?.budget?.maxModelCalls);
  }

  agentStateOperation(claim: ClaimedRun, body: unknown, preparePause: (tools: WorkerToolCall[]) => PreparedCall[],
                      steering = false, toolSchemas?: (names: readonly string[]) => ToolDefinition[]): unknown {
    return this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      if (!run || !this.authorized(run)
        || !this.db.get("SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?", claim.id, claim.leaseId)) return undefined;
      if (!isWorkerMessage("HostRequest", body)) throw new InvalidAgentState();
      if (run.state === "cancelled") return this.agentState.settleCancelled?.(claim, body);
      if (run.state !== "running" && run.state !== "waiting_computer" && run.state !== "waiting_user") return undefined;
      // The previous checkpoint can only be read before a queued desktop tool starts.
      if (run.state === "waiting_computer" && body.operation !== "get") return undefined;
      if (run.state === "waiting_user" && body.operation !== "pause") return undefined;
      const isSteering = body.operation === "steeringPull" || body.operation === "steeringOffer" || body.operation === "steeringAck";
      if (isSteering && !steering) return undefined;
      const result = body.operation === "admit" || body.operation === "report" ? this.applyModelBudget(run, claim.leaseId, "agent", body)
        : body.operation === "steeringPull" ? this.steering.instructions(run)
        : body.operation === "steeringOffer" ? this.steering.offer(run, body.ids)
        : body.operation === "steeringAck" ? this.steering.acknowledge(run, body.ids)
        : body.operation === "toolImage" ? this.tools.image(run.id, run.attempt ?? 0, body.digest)
        : body.operation === "toolSchemas" ? toolSchemas?.(body.names)
        : body.operation === "group" ? this.agentGroupContext(run)
        : body.operation === "pause" ? this.recordAgentPause(claim, body, preparePause) : this.agentState.apply(claim, body);
      if (result !== undefined && !isWorkerMessage(agentHostReplySchemas[body.operation], { value: result })) {
        throw new Error("Invalid Agent host callback reply");
      }
      return result;
    });
  }

  private recordAgentPause(claim: ClaimedRun, { event, tools }: Extract<AgentHostRequest, { operation: "pause" }>,
                           prepare: (tools: WorkerToolCall[]) => PreparedCall[]): null {
    if (event.payload.reason !== "awaiting_confirmation" || new Set(tools.map(({ interruptId }) => interruptId)).size !== tools.length
      || new Set(tools.map(({ callId }) => callId)).size !== tools.length) throw new InvalidAgentState();
    const digest = createHash("sha256").update(JSON.stringify(tools)).digest("hex");
    const prior = this.db.get<{ eventId: string; digest: string }>(
      "SELECT event_id AS eventId, tool_digest AS digest FROM agent_pause_receipts WHERE execution_id = ?", claim.leaseId);
    this.agentState.apply(claim, { operation: "record", event });
    if (prior) {
      if (prior.eventId !== event.event_id || prior.digest !== digest) throw new AgentStateConflict();
      return null;
    }
    if (!this.agentState.hasPause(claim, claim.leaseId)) throw new AgentStateConflict();
    this.writeToolPause(claim.id, claim.leaseId.replaceAll("-", ""), prepare(tools), Date.now() + 20 * 60_000, undefined, claim.leaseId);
    this.db.prepare("INSERT INTO agent_pause_receipts VALUES (?, ?, ?)").run(claim.leaseId, event.event_id, digest);
    return null;
  }

  private agentGroupContext(run: RunRecord) {
    if (!run.groupId || !run.originMessageId) return undefined;
    const group = this.groups.get(run.groupId);
    const entry = this.groups.message(run.groupId, run.originMessageId);
    const frozen = this.db.get<{ snapshot: string }>(`
      SELECT c.snapshot FROM agent_requests a JOIN context_snapshots c ON c.execution_id = a.context_execution_id
      WHERE a.run_id = ? AND a.attempt = ? AND c.run_id = a.run_id AND c.attempt = a.attempt`, run.id, run.attempt ?? 0);
    if (!group || !entry || !frozen) return undefined;
    const message = agentGroupMessage(entry);
    const snapshot = JSON.parse(frozen.snapshot) as ContextSnapshot;
    const allowed = new Set(snapshot.fragments.flatMap((fragment) => fragment.kind === "source" ? [fragment.sourceId] : []));
    const messages = run.parentRunId ? []
      : this.groups.before(group.id, message.id).reverse().filter(({ id }) => allowed.has(id)).map(agentGroupMessage);
    const mentionedBotIds = [...new Set([...message.mentionedBotIds, run.botId])];
    const source = run.parentRunId ? { ...message, text: "", artifacts: [], mentionedBotIds } : { ...message, mentionedBotIds };
    return { groupId: group.id, name: group.name, source, messages };
  }

  completedAgentReply(claim: ClaimedRun): string | undefined {
    return this.agentState.completedReply(claim, claim.leaseId);
  }

  nativeAgentFailure(claim: ClaimedRun) {
    return this.agentState.failure(claim, claim.leaseId);
  }

  hasNativePause(run: Run, executionId: string): boolean {
    return this.agentState.hasPause(run, executionId);
  }

  nativeAgentSnapshot(run: Run): NativeAgentSnapshot | undefined {
    const attempt = run.attempt ?? 0;
    const stored = this.db.get<{ body: string; toolBindings: string | null; memoryIds: string | null }>(
      "SELECT body, tool_bindings AS toolBindings, memory_ids AS memoryIds FROM agent_requests WHERE run_id = ? AND attempt = ?", run.id, attempt);
    if (!stored) return undefined;
    // Before bindings were snapshotted, only a recorded tool call can prove which grant was used.
    const toolBindings = stored.toolBindings === null ? Object.fromEntries(this.db.all<{ name: string; binding: string }>(`
      SELECT name, MIN(binding) AS binding FROM tool_calls WHERE run_id = ? AND attempt = ? AND binding IS NOT NULL
      GROUP BY name HAVING COUNT(DISTINCT binding) = 1`, run.id, attempt).map(({ name, binding }) => [name, binding]))
      : JSON.parse(stored.toolBindings) as NativeAgentSnapshot["toolBindings"];
    return { request: JSON.parse(stored.body) as ExecutionRequest, toolBindings,
      ...(stored.memoryIds !== null ? { memoryIds: JSON.parse(stored.memoryIds) as string[] } : {}) };
  }

  nativeAgentSessionId(run: ClaimedRun): string {
    return this.agentState.sessionId(run);
  }

  rememberNativeRequest(run: ClaimedRun, snapshot: NativeAgentSnapshot): NativeAgentSnapshot {
    return this.db.transaction(() => {
      const saved = this.nativeAgentSnapshot(run);
      if (saved) return saved;
      const conversationId = run.groupId ?? run.conversationId;
      let sessionId: string | null = null;
      if (conversationId) {
        this.db.prepare("INSERT INTO bot_sessions VALUES (?, ?, ?) ON CONFLICT (conversation_id, bot_id) DO NOTHING")
          .run(randomUUID(), conversationId, run.botId);
        sessionId = this.db.get<{ id: string }>("SELECT id FROM bot_sessions WHERE conversation_id = ? AND bot_id = ?",
          conversationId, run.botId)!.id;
      }
      this.db.prepare(`INSERT INTO agent_requests (run_id, attempt, body, context_execution_id, session_id, tool_bindings, memory_ids)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(run.id, run.attempt ?? 0, JSON.stringify(snapshot.request), run.leaseId, sessionId, JSON.stringify(snapshot.toolBindings),
          snapshot.memoryIds ? JSON.stringify(snapshot.memoryIds) : null);
      return snapshot;
    });
  }

  runCreatedAt(runId: string): string | undefined {
    return this.db.get<{ at: string }>("SELECT at FROM events WHERE run_id = ? ORDER BY id LIMIT 1", runId)?.at;
  }

  runContext(run: Run, attempt?: number): RunContext | undefined {
    const row = this.db.get<{ attempt: number; createdAt: string; snapshot: string }>(`
      SELECT attempt, created_at AS createdAt, snapshot FROM context_snapshots
      WHERE run_id = ? AND (? IS NULL OR attempt = ?) ORDER BY rowid DESC LIMIT 1
    `, run.id, attempt ?? null, attempt ?? null);
    if (!row) return undefined;
    const saved = JSON.parse(row.snapshot) as ContextSnapshot;
    const history = run.groupId || this.specialist(run.id) || saved.sourceRevision !== undefined ? this.historyBefore(run) : this.privateHistoryBefore(run, saved.fragments.flatMap((fragment) =>
      fragment.kind === "source" ? [fragment.sourceId] : fragment.sourceIds));
    return { ...saved, runId: run.id, attempt: row.attempt, createdAt: row.createdAt,
      modelHistory: materializeContext(history, saved.fragments) };
  }

  appendRunOutput(claim: ClaimedRun, text: string, phase?: "opening" | "replace"): void {
    this.db.transaction(() => {
      const run = this.runRecord(claim.id);
      if (!run || run.state !== "running" || (run.handoffBotId && phase !== "opening") || !this.authorized(run)
        || !this.db.get(`SELECT 1 FROM run_leases WHERE run_id = ? AND id = ?
          AND NOT EXISTS (SELECT 1 FROM agent_pause_receipts WHERE execution_id = run_leases.id)`, claim.id, claim.leaseId)) return;
      if (phase === "opening" && run.outputPreview) return;
      const preview = phase === "replace" ? "" : run.outputPreview ?? "";
      const delta = text.slice(0, phase === "opening" ? 220 : 64_000 - preview.length).toWellFormed();
      if (!delta) return;
      const replace = phase === "replace" && !!run.outputPreview;
      this.writeRunOutput(run.id, run, (run.outputRevision ?? 0) + 1, preview + delta, delta, replace);
    });
  }

  private clearRunOutput(runId: string): void {
    const existing = this.db.get<Pick<Run, "groupId" | "conversationId" | "attempt"> & { revision: number }>(`
      SELECT group_id AS groupId, conversation_id AS conversationId, execution_attempt AS attempt, output_revision AS revision
      FROM runs WHERE id = ? AND output_preview IS NOT NULL
    `, runId);
    if (existing) this.writeRunOutput(runId, existing, existing.revision + 1, null, null);
  }

  private writeRunOutput(runId: string, { groupId, conversationId, attempt }: Pick<Run, "groupId" | "conversationId" | "attempt">,
                         revision: number, preview: string | null, delta: string | null, replace = false): void {
    const change: RunOutputChange = { revision, delta, ...(replace ? { replace: true } : {}) };
    const at = new Date().toISOString();
    this.db.prepare("UPDATE runs SET output_preview = ?, output_revision = ? WHERE id = ?").run(preview, revision, runId);
    this.db.prepare("INSERT INTO events (run_id, state, at, kind, payload) VALUES (?, '', ?, 'run.output_changed', ?)")
      .run(runId, at, JSON.stringify(change));
    this.runEventChanged(runId, conversationId);
    if (groupId) this.groups.addEvent(groupId, { type: "group.run.output_changed", runId, attempt, change }, at);
  }

  private addEvent(runId: string, state: RunState, keepQueueOrder = false, stage?: RunFailureStage): void {
    const at = new Date().toISOString();
    const route = this.db.get<Pick<Run, "groupId" | "conversationId" | "attempt" | "error"> & { messageId: string }>(`
      SELECT conversation_id AS conversationId, group_id AS groupId, origin_message_id AS messageId,
             execution_attempt AS attempt, error FROM runs WHERE id = ?
    `, runId);
    const attempt = route?.attempt;
    const error = state === "failed" || state === "interrupted" ? route?.error : null;
    const detail = error ? { error, failureStage: failureStage(error, stage) } : {};
    const entry = this.db.prepare("INSERT INTO events (run_id, state, at, payload) VALUES (?, ?, ?, ?)")
      .run(runId, state, at, attempt || error ? JSON.stringify({ attempt: attempt || undefined, ...detail }) : null);
    this.recordRunDiagnostic(runId, { event: "run.state_changed", state, at, eventId: Number(entry.lastInsertRowid), ...detail }, attempt);
    if (state === "queued" && !keepQueueOrder) {
      this.db.prepare("UPDATE runs SET queue_order = ? WHERE id = ?").run(entry.lastInsertRowid, runId);
    }
    this.runEventChanged(runId, route?.conversationId);
    if (isTerminal(state)) {
      this.resolveSpecialistWait(runId);
      for (const task of this.db.all<{ id: string }>("SELECT child_id AS id FROM subagent_tasks WHERE root_id = ?", runId)) {
        this.stopSpecialist(task.id);
      }
    }
    if (route?.groupId) {
      this.addGroupRunEvent(route.groupId, route.messageId, this.withTeamProgress(this.getRun(runId)!), state, at);
    } else if (isTerminal(state)) {
      const coordinator = this.groupTeam.task(runId)?.coordinatorId;
      const root = coordinator && this.runRecord(coordinator);
      if (root && root.groupId && root.originMessageId && !isTerminal(root.state)) {
        this.addGroupRunEvent(root.groupId, root.originMessageId, this.withTeamProgress(root), root.state, at);
      }
    }
  }

  private addGroupRunEvent(groupId: string, messageId: string, run: Run, state: RunState, at: string) {
    const { id, botId, parentRunId, childRunId, attempt, teamProgress } = run;
    this.groups.addEvent(groupId, {
      type: "group.run.state_changed", run: { id, botId, parentRunId, childRunId, state, attempt,
        ...(teamProgress && { teamProgress }) }, sourceMessageId: messageId,
    }, at);
  }

  observeRuns(observer: DiagnosticObserver): void {
    this.diagnosticObserver = observer;
  }

  recordRunDiagnostic(runId: string, activity: DiagnosticActivity, attempt?: number): void {
    if (!this.diagnosticObserver) return;
    this.db.afterCommit(() => {
      try {
        const trace = runTrace(this.db, runId, attempt);
        if (!trace) return;
        if (activity.event === "run.state_changed") {
          const prior = this.db.get<{ at: string }>(`SELECT at FROM events WHERE run_id = ? AND kind = 'run.state_changed'
            AND id < ? ORDER BY id DESC LIMIT 1`, runId, activity.eventId);
          if (prior) activity.elapsedMs = Math.max(0, Date.parse(activity.at) - Date.parse(prior.at));
        }
        this.diagnosticObserver?.({ ...trace, ...activity });
      } catch {
        // Diagnostics cannot change the outcome of an already committed operation.
      }
    });
  }

  private runEventChanged(runId: string, conversationId: string | null | undefined): void {
    this.db.eventChanged(`run:${runId}`);
    this.db.eventChanged("runs");
    if (conversationId) this.db.eventChanged(`conversation:${conversationId}`);
  }

  eventsAfter(runId: string, cursor: number, deliveryPrincipal?: Principal, limit = -1): RunEvent[] {
    return this.readRunEvents("run_id = ?", runId, cursor, !!deliveryPrincipal && this.deliveryOwner(runId, deliveryPrincipal), limit);
  }

  runEventPage(runId: string, cursor: number, deliveryPrincipal?: Principal) {
    const entries = this.eventsAfter(runId, cursor, deliveryPrincipal, eventPageSize + 1);
    return { events: entries.slice(0, eventPageSize), more: entries.length > eventPageSize };
  }

  canReadExecutionEvents(runId: string, principal: Principal): boolean {
    return this.deliveryOwner(runId, principal) && this.canReadRunEvent(runId, principal);
  }

  executionEventPage(runId: string, cursor: number, principal: Principal) {
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RangeError("Invalid execution event cursor");
    if (!this.canReadExecutionEvents(runId, principal)) return undefined;
    const run = this.getRun(runId);
    if (!run) return undefined;
    const rows = this.db.all<{ id: number; runId: string; attempt: number; at: string; detail: string }>(`
      SELECT id, run_id AS runId, attempt, at, detail FROM run_execution_events
      WHERE run_id = ? AND id > ? ORDER BY id LIMIT ${eventPageSize + 1}
    `, runId, cursor);
    return {
      events: rows.slice(0, eventPageSize).map(({ detail, ...identity }) => ({ ...JSON.parse(detail), ...identity }) as ExecutionEvent),
      more: rows.length > eventPageSize,
      terminal: isTerminal(run.state),
    };
  }

  conversationEventsAfter(conversationId: string, cursor: number): RunEvent[] {
    return this.readRunEvents("run_id IN (SELECT id FROM runs WHERE conversation_id = ?)", conversationId, cursor, false, eventPageSize);
  }

  private runFeedVisibility(principal: Principal) {
    return [...visibility(principal), Number(this.features.enabled("group-chat")), principal.userId];
  }

  visibleRunEvents(principal: Principal, { runId, conversationId }: RunEventFilter, cursor: number) {
    // Even an empty page can advance past events outside this subscriber's scope.
    const latest = this.db.get<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM events")!.id;
    const scope: string[] = [];
    const keys: string[] = [];
    if (runId) {
      scope.push("events.run_id = ?");
      keys.push(runId);
    }
    if (conversationId) {
      scope.push("runs.conversation_id = ?");
      keys.push(conversationId);
    }
    const rows = this.db.all<RunEventRow>(`
      SELECT ${eventColumns} FROM events JOIN runs ON runs.id = events.run_id
      WHERE events.id > ? AND events.id <= ? AND ${visibleRunFeed}
      ${scope.length ? "AND " + scope.join(" AND ") : ""}
      ORDER BY events.id LIMIT ${eventPageSize}
    `, cursor, latest, ...this.runFeedVisibility(principal), ...keys);
    return { events: rows.map(publicRunEvent), scanned: rows.length === eventPageSize ? rows.at(-1)!.id : latest };
  }

  canReadRunEvent(runId: string, principal: Principal, delivery = false): boolean {
    return !!this.db.get(`SELECT 1 FROM runs WHERE id = ? AND ${visibleRunFilter}
      AND (? OR group_id IS NULL) AND (? = 0 OR owner_id = ?)`,
      runId, ...visibility(principal), Number(this.features.enabled("group-chat")), Number(delivery), principal.userId);
  }

  private readRunEvents(scope: string, id: string, cursor: number, includeDeliveries: boolean, limit: number): RunEvent[] {
    return this.db.all<RunEventRow>(`
      SELECT ${eventColumns} FROM events
      WHERE ${scope} AND events.id > ? AND (? OR kind <> 'run.delivery_changed') ORDER BY events.id LIMIT ?
    `, id, cursor, Number(includeDeliveries), limit).map(publicRunEvent);
  }

  private interruptTools(runId: string): void {
    const expired = this.actions.expire(runId);
    this.tools.interrupt(runId);
    this.db.prepare("UPDATE host_tool_waits SET cancelled = 1 WHERE run_id = ? AND resolution_hash IS NULL").run(runId);
    for (const id of expired) this.addDetailEvent(runId, "action.expired", id);
  }

  private addDetailEvent(runId: string, type: ActionInboxEvent["type"] | "artifact.published", referenceId: string): void {
    this.db.prepare("INSERT INTO events (run_id, state, at, kind, reference_id) VALUES (?, '', ?, ?, ?)")
      .run(runId, new Date().toISOString(), type, referenceId);
    const run = this.db.get<Pick<Run, "conversationId">>("SELECT conversation_id AS conversationId FROM runs WHERE id = ?", runId);
    this.runEventChanged(runId, run?.conversationId);
    if (type !== "artifact.published") this.db.eventChanged("actions");
  }

  listMemories(botId: string, limit?: number, visibility?: MemoryVisibility) {
    return this.memories.listMemories(botId, limit, visibility);
  }

  memoryRevision() {
    return this.memories.memoryRevision();
  }

  searchMemories(botId: string, query: string, visibility?: MemoryVisibility) {
    return this.memories.searchMemories(botId, query, visibility);
  }

  iterateMemories(botId: string, visibility?: MemoryVisibility) {
    return this.memories.iterateMemories(botId, visibility);
  }

  recallCandidates(botId: string, input: string, recentLimit: number, visibility?: MemoryVisibility) {
    return this.memories.recallCandidates(botId, input, recentLimit, visibility);
  }

  addMemory(botId: string, text: string, settings?: MemorySettings, source?: MemorySource) {
    return this.memories.addMemory(botId, text, settings, source);
  }

  captureMemories(botId: string, texts: readonly string[], source: MemorySource & { runId: string }): void {
    this.memories.captureMemories(botId, texts, source);
  }

  reconcileCapturedMemories(botId: string, changes: readonly CapturedMemoryChange[], source: MemorySource & { runId: string }): void {
    this.memories.reconcileCapturedMemories(botId, changes, source);
  }

  updateMemory(botId: string, memoryId: string, edit: MemoryEdit, source?: MemorySource) {
    return this.memories.updateMemory(botId, memoryId, edit, source);
  }

  deleteMemory(botId: string, memoryId: string, source?: MemorySource) {
    return this.memories.deleteMemory(botId, memoryId, source);
  }

  deleteMemoryIfVersion(botId: string, memoryId: string, expectedVersion: number, source?: MemorySource) {
    return this.memories.deleteMemoryIfVersion(botId, memoryId, expectedVersion, source);
  }

  findMemories(botId: string, exactTextOrId: string) {
    return this.memories.findMemories(botId, exactTextOrId);
  }

  memoryHistory(botId: string, memoryId: string) {
    return this.memories.memoryHistory(botId, memoryId);
  }

  close(): void {
    this.db.close();
  }
}
