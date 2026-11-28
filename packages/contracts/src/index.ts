export interface Bot { id: string; name: string; instructions: string }
export interface Conversation { id: string; botId: string }
export interface Memory { id: string; botId: string; text: string }
export interface LocalUser { id: string; name: string }
export type AppScope = "bots" | "groups";
export interface Application { id: string; name: string; scopes: AppScope[] }
export interface WebhookSpec {
  name: string;
  botId: string;
  instruction: string;
  payloadFields?: string[];
  groupId?: string;
  handoffBotId?: string;
}
export interface WebhookRule {
  id: string;
  name: string;
  botId: string;
  instruction: string;
  payloadFields: string[];
  groupId: string | null;
  handoffBotId: string | null;
  enabled: boolean;
}
export interface WebhookRegistration { rule: WebhookRule; secret: string }
export interface WebhookReceipt { runId: string; duplicate: boolean }
export type ScheduleCadence = "once" | "daily" | "weekly" | "weekdays";
export interface ScheduleSpec {
  name: string;
  botId: string;
  instruction: string;
  groupId?: string;
  handoffBotId?: string;
  startAtLocal: string;
  timeZone: string;
  cadence: ScheduleCadence;
}
export interface Schedule extends Omit<ScheduleSpec, "groupId" | "handoffBotId"> {
  id: string;
  groupId: string | null;
  handoffBotId: string | null;
  enabled: boolean;
  nextRunAt: string | null;
}
export interface ScheduleOccurrence {
  id: string;
  scheduledAt: string;
  mode: "automatic" | "manual";
  status: "enqueued" | "missed" | "busy" | "authorization_revoked";
  runId: string | null;
}
export interface Group { id: string; name: string; ownerId: string }
export type MemberKind = "user" | "bot";
export interface GroupMember { kind: MemberKind; id: string; name: string }
export interface GroupMessage {
  id: string;
  groupId: string;
  authorKind: MemberKind;
  authorId: string;
  authorName: string;
  source?: "chat" | "webhook" | "schedule";
  text: string;
  mentionedBotIds: string[];
  at: string;
  runId: string | null;
}
export interface GroupDispatch { message: GroupMessage; runs: Run[] }
export type GroupEvent = { id: number; groupId: string; at: string } & (
  | { type: "group.message.created"; message: GroupMessage }
  | { type: "group.run.state_changed"; run: Pick<Run, "id" | "botId" | "parentRunId" | "childRunId" | "state">; sourceMessageId: string }
);

export type RunState = "queued" | "running" | "waiting_child" | "succeeded" | "failed" | "interrupted";
export interface Run {
  id: string;
  botId: string;
  conversationId: string | null;
  groupId: string | null;
  parentRunId: string | null;
  childRunId: string | null;
  input: string;
  state: RunState;
  output: string | null;
  error: string | null;
}

export interface RunEvent {
  id: number;
  type: "run.state_changed";
  runId: string;
  state: RunState;
  at: string;
}

export interface Turn {
  input: string;
  output: string;
}

export interface ExecutionRequest {
  protocol: 1;
  runId: string;
  bot: Bot;
  input: string;
  history: Turn[];
  memories: string[];
  groupHistory?: Pick<GroupMessage, "authorKind" | "authorName" | "text">[];
  handoff?: { fromBotId: string; output: string };
}

export interface ExecutionResult {
  protocol: 1;
  runId: string;
  output: string;
}

export const isTerminal = (state: RunState): boolean =>
  state === "succeeded" || state === "failed" || state === "interrupted";
