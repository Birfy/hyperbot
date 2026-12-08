import type { ModelBudgetGrant, McpConnection, McpCatalogTool, McpCatalogResource, McpCallReply, SkillResource } from "@hyperbot/core";
import type { BotModel, BotModelCatalog, ExecutionRequest, GroupMessage, NativeToolResume, ToolCatalogEntry, ToolDefinition, WorkerToolCall, WorkerToolReply } from "@hyperbot/contracts";
import schema from "@hyperbot/contracts/worker-protocol-v1.json" with { type: "json" };
import { Ajv2020 } from "ajv/dist/2020.js";

const validators = new Ajv2020().addSchema(schema);

type RunEnvelope = Pick<ExecutionRequest, "protocol" | "runId">;
type Continuation = RunEnvelope & { continuation: string; persistent?: NativeToolResume | null };
type Answer = RunEnvelope & { output: string };
type Pause = RunEnvelope & { continuation: string; tools: WorkerToolCall[] };
type WorkerError = { error: string };

export type AgentHostEvent = {
  event_id: string;
  agent_id: string;
  execution_id: string;
  local_seq: number;
  namespace_id: "hyperbot";
  request_id: string;
  session_id: string;
  source_ref: string;
} & (
  | { event_type: "execution.final"; payload: { status: "completed" | "ignored" | "cancelled" | "failed"; output_refs?: string[] } }
  | { event_type: "execution.paused"; payload: { reason: string } }
  | { event_type: "output.proposed"; payload: { output_id: string; target_ref: string; share_mode: string; text?: string | null } }
  | { event_type: "participation.decided" | "execution.started" | "progress.updated" | "reply.delta" | "model.completed"
      | "tool.intent" | "tool.completed" | "window.switched"; payload: Record<string, unknown> }
);

export type AgentHostWindowData = { encoding: "text" | "base64"; data: string };
export type AgentHostWindowRequest =
  | { operation: "get" | "scan" | "delete" | "deletePrefix"; key: string }
  | { operation: "put" | "reserve"; key: string; data: AgentHostWindowData; expiresIn?: number | null };

export type AgentHostRequest =
  | { operation: "record"; event: AgentHostEvent }
  | { operation: "pause"; event: Extract<AgentHostEvent, { event_type: "execution.paused" }>; tools: WorkerToolCall[] }
  | { operation: "read"; executionId: string }
  | { operation: "admit"; modelCallId: string; auxiliary?: "reply_opening" | null }
  | { operation: "report"; modelCallId: string; usage: Record<string, unknown> }
  | { operation: "group" }
  | { operation: "toolImage"; digest: string }
  | { operation: "toolSchemas"; names: string[] }
  | { operation: "steeringPull" }
  | { operation: "steeringOffer"; ids: string[] }
  | { operation: "steeringAck"; ids: string[] }
  | AgentHostWindowRequest;

export const agentHostReplySchemas = {
  record: "HostCommitReply",
  pause: "HostCommitReply",
  read: "HostHistoryReply",
  admit: "HostBooleanReply",
  report: "HostCommitReply",
  group: "HostGroupReply",
  toolImage: "HostToolImageReply",
  toolSchemas: "HostToolSchemasReply",
  steeringPull: "HostSteeringReply",
  steeringOffer: "HostCommitReply",
  steeringAck: "HostCommitReply",
  get: "HostWindowReply",
  scan: "HostScanReply",
  delete: "HostDeleteReply",
  deletePrefix: "HostDeleteReply",
  put: "HostBooleanReply",
  reserve: "HostBooleanReply",
} as const satisfies Record<AgentHostRequest["operation"], keyof WorkerMessages>;

export interface WorkerMessages {
  RunRequest: RunEnvelope;
  WebpageReadRequest: RunEnvelope & { url: string; extended?: boolean };
  WebpageReadReply: RunEnvelope & { status: "ok" | "unavailable"; reason?: string | null; httpStatus?: number | null; url: string; title: string; text: string; truncated: boolean };
  ExecutionRequest: ExecutionRequest;
  ToolDefinition: ToolDefinition;
  ToolCatalogEntry: ToolCatalogEntry;
  Continuation: Continuation;
  ResumeRequest: Continuation & { replies: WorkerToolReply[] };
  HealthReply: { protocol: 1; workerId: string };
  ModelSelection: BotModel;
  ModelCatalogReply: BotModelCatalog;
  CompactContextRequest: RunEnvelope & { model?: BotModel; usageHost?: ModelBudgetGrant; budget: number; messages: { role: "user" | "assistant"; text: string }[] };
  MemoryExtractionRequest: RunEnvelope & { model?: BotModel; usageHost?: ModelBudgetGrant; statements: string[] };
  MemoryExtractionReply: RunEnvelope & { indices: number[] };
  MemoryReviewRequest: RunEnvelope & { model?: BotModel; usageHost?: ModelBudgetGrant; text: string; existing: string[] };
  MemoryReviewReply: RunEnvelope & { kind: "add" | "skip" | "replace"; index?: number };
  MemoryRecallRequest: RunEnvelope & { query: string; documents: string[] };
  MemoryRecallReply: RunEnvelope & { indices: number[] };
  McpDiscoverRequest: RunEnvelope & { server: McpConnection; names: readonly string[] };
  McpDiscoverReply: RunEnvelope & { tools: McpCatalogTool[] };
  McpCallRequest: RunEnvelope & { server: McpConnection; name: string; revision: string; arguments: Record<string, unknown> };
  McpCallReply: RunEnvelope & McpCallReply;
  McpResourceDiscoverRequest: RunEnvelope & { server: McpConnection; uris: readonly string[] };
  McpResourceDiscoverReply: RunEnvelope & { resources: McpCatalogResource[] };
  McpResourceReadRequest: RunEnvelope & { server: McpConnection; uri: string; revision: string };
  SkillDiscoveryRequest: RunEnvelope & { query: string; skills: readonly { name: string; description: string }[] };
  SkillDiscoveryReply: RunEnvelope & { names: string[] };
  SkillLoadRequest: RunEnvelope & { name: string; markdown: string; resources?: readonly SkillResource[] };
  SkillLoadReply: RunEnvelope & { description: string; content: string; resources?: SkillResource[] };
  AttachmentReadRequest: RunEnvelope & { format: "pdf" | "docx" | "xlsx" | "pptx" | "zip" | "mp3" | "wav"; data: string; offset: number; member?: string };
  AttachmentReadReply: RunEnvelope & { text: string; nextOffset: number | null; preview?: string | null };
  CompactContextReply: Answer & { processor: "FullCompactProcessor" };
  WorkerAnswer: Answer;
  WorkerPause: Pause;
  WorkerError: WorkerError;
  AnswerFrame: Answer & { type: "result" };
  PauseFrame: Pause & { type: "result" };
  OutputFrame: { type: "output"; text: string; opening?: true | null };
  ErrorFrame: WorkerError & { type: "error"; status: 409 | 410 | 502 | 503 | 504 };
  HostRequest: AgentHostRequest;
  HostToolImageReply: { value: string | null };
  HostToolSchemasReply: { value: ToolDefinition[] };
  HostCommitReply: { value: null };
  HostSteeringReply: { value: { id: string; text: string; received: boolean }[] };
  HostBooleanReply: { value: boolean };
  HostDeleteReply: { value: number };
  HostWindowReply: { value: AgentHostWindowData | null };
  HostScanReply: { value: Record<string, AgentHostWindowData> };
  HostHistoryReply: { value: AgentHostEvent[] };
  HostGroupReply: { value: { groupId: string; name: string; source: GroupMessage; messages: GroupMessage[] } };
  HostError: { error: "not_found" | "invalid_execution_grant" | "invalid_agent_state" | "agent_state_conflict" };
}

export function isWorkerMessage<Name extends keyof WorkerMessages>(name: Name, value: unknown): value is WorkerMessages[Name] {
  const validate = validators.getSchema(`${schema.$id}#/$defs/${name}`);
  if (!validate) throw new Error(`Missing Worker protocol schema for ${name}`);
  return validate(value) === true;
}
