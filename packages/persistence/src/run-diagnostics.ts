import { createHash } from "node:crypto";
import type { AutomationSource, RunFailureStage, RunState } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

export function failureStage(error: string, fallback: RunFailureStage = "execution"): RunFailureStage {
  switch (error) {
    case "execution_authorization_revoked": return "authorization";
    case "action_expired": return "human_input";
    case "tool_outcome_unknown": return "tool";
    case "agent_iteration_limit": return "execution";
    case "handoff_invalid": case "handoff_bot_unavailable": case "handoff_policy_denied": return "handoff";
    case "agent_context_unfit": case "context_compressor_fallback": case "memory_retriever_fallback":
    case "memory_context_unavailable": case "input_artifact_context_unavailable": case "run_hooks_changed": return "context";
    case "computer_backend_changed": return "tool";
    case "host_restarted": case "worker_disconnected": case "worker_timeout": case "worker_unavailable":
    case "continuation_unavailable": return "worker";
    case "steering_unavailable": case "group_chat_unavailable": case "bot_handoff_unavailable": case "app_connections_unavailable": return "configuration";
    default: return fallback;
  }
}

type RunTrace = {
  runId: string;
  botId: string;
  executionId: string | null;
  workerId: string | null;
  conversationId: string | null;
  parentRunId: string | null;
  triggerSource: AutomationSource | "chat" | "task";
  triggerId: string | null;
  triggerOccurrenceId: string | null;
  triggerEventHash?: string;
  agentSessionId: string | null;
  resultMessageId: string | null;
  attempt: number;
};

export type DiagnosticActivity =
  | { event: "run.state_changed"; state: RunState; eventId: number; at: string; elapsedMs?: number;
      error?: string; failureStage?: RunFailureStage }
  | { event: "run.delivery"; deliveryId: string; deliveryAttempt: number; artifactId: string | null;
      messageId: string | null; status: "pending" | "published"; error?: "result_delivery_pending"; elapsedMs: number }
  | { event: "run.issue"; code?: string; failureStage?: RunFailureStage };
export type RunDiagnostic = RunTrace & DiagnosticActivity;
export type DiagnosticObserver = (diagnostic: RunDiagnostic) => void;

export function runTrace(db: Sqlite, runId: string, attempt: number | undefined): RunTrace | undefined {
  const record = db.get<Omit<RunTrace, "triggerEventHash"> & { externalEventId: string | null }>(`
    SELECT r.id AS runId, r.bot_id AS botId, e.execution_id AS executionId, e.worker_id AS workerId,
      r.conversation_id AS conversationId, r.parent_run_id AS parentRunId,
      COALESCE(r.trigger_source, CASE WHEN r.origin_message_id IS NULL THEN 'task' ELSE 'chat' END) AS triggerSource,
      COALESCE(s.schedule_id, w.webhook_id, t.trigger_id, r.origin_message_id) AS triggerId,
      s.id AS triggerOccurrenceId, COALESCE(w.external_id, t.event_id) AS externalEventId,
      COALESCE(a.session_id, a.run_id) AS agentSessionId, result.id AS resultMessageId,
      COALESCE(?, r.execution_attempt) AS attempt
    FROM runs r
    LEFT JOIN schedule_occurrences s ON s.run_id = COALESCE(r.parent_run_id, r.id)
    LEFT JOIN webhook_deliveries w ON w.run_id = COALESCE(r.parent_run_id, r.id)
    LEFT JOIN connector_trigger_deliveries t ON t.run_id = COALESCE(r.parent_run_id, r.id)
    LEFT JOIN run_attempt_executions e ON e.run_id = r.id AND e.attempt = COALESCE(?, r.execution_attempt)
    LEFT JOIN messages result ON result.run_id = r.id
    LEFT JOIN agent_requests a ON a.run_id = r.id AND a.attempt = COALESCE(?, r.execution_attempt)
    WHERE r.id = ?
  `, attempt ?? null, attempt ?? null, attempt ?? null, runId);
  if (!record) return undefined;
  const { externalEventId, ...trace } = record;
  return externalEventId ? { ...trace, triggerEventHash: createHash("sha256").update(externalEventId).digest("hex") } : trace;
}
