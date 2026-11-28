import { randomUUID } from "node:crypto";
import type { ActionRequest, ActionResolution, Artifact, ToolDefinition, WorkerToolCall } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";
import { subjectManages } from "./access.js";

export interface ToolPause { runId: string; continuation: string; expiresAt: number; workerId: string | null; nativeExecutionId: string | null }
export interface ToolCallRecord {
  id: string;
  runId: string;
  interruptId: string;
  name: string;
  version: string;
  effect: ToolDefinition["effect"] | null;
  binding: string | null;
  parameters: Record<string, unknown>;
  status: "ready" | "pending" | "executing" | "complete" | "denied" | "failed" | "unknown";
  content: string | null;
  image: string | null;
}

export interface PreparedCall extends WorkerToolCall {
  definition?: ToolDefinition;
  binding?: string;
}

type ActionRow = Omit<ActionRequest, "parameters" | "resolution" | "expiresAt" | "connectionId" | "resolvedBy" | "resolvedAt"> & {
  parameters: string; resolution: string | null; expiresAt: number; connectionId: string | null;
  resolvedBy: string | null; resolvedAt: string | null;
};
const actionSelect = `SELECT a.id, c.run_id AS runId, r.bot_id AS botId, c.name AS toolName,
  CASE WHEN c.name = 'computer_request_takeover' THEN 'takeover' ELSE a.kind END AS kind, a.status,
  c.parameters, a.expires_at AS expiresAt, a.resolution, a.resolved_by AS resolvedBy, a.resolved_at AS resolvedAt,
  g.connection_id AS connectionId FROM action_requests a
  JOIN tool_calls c ON c.id = a.id JOIN runs r ON r.id = c.run_id LEFT JOIN connector_grants g ON g.id = c.binding`;
const artifactSelect = `SELECT a.id, a.run_id AS runId, a.name, a.media_type AS mediaType, a.size,
  a.created_at AS createdAt, r.group_id AS groupId, a.published FROM artifacts a JOIN runs r ON r.id = a.run_id`;
const pauseSelect = `SELECT run_id AS runId, continuation, expires_at AS expiresAt, worker_id AS workerId,
  native_execution_id AS nativeExecutionId FROM tool_pauses`;
const noLease = "NOT EXISTS (SELECT 1 FROM run_leases WHERE run_leases.run_id = tool_pauses.run_id)";

export class ToolStore {
  private images = new Map<string, { id: string; data: string }>();

  constructor(private db: Sqlite) {}

  enabled(botId: string): Set<string> {
    return new Set(this.db.all<{ name: string }>("SELECT name FROM bot_tools WHERE bot_id = ?", botId).map(({ name }) => name));
  }

  setEnabled(botId: string, name: string, enabled: boolean): void {
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO bot_tools VALUES (?, ?)").run(botId, name);
    else this.db.prepare("DELETE FROM bot_tools WHERE bot_id = ? AND name = ?").run(botId, name);
  }

  createPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
              workerId?: string, nativeExecutionId?: string): string[] {
    this.db.prepare("INSERT INTO tool_pauses (run_id, continuation, expires_at, worker_id, native_execution_id) VALUES (?, ?, ?, ?, ?)")
      .run(runId, continuation, expiresAt, workerId ?? null, nativeExecutionId ?? null);
    const actions: string[] = [];
    const attempt = this.db.get<{ attempt: number }>("SELECT execution_attempt AS attempt FROM runs WHERE id = ?", runId)!.attempt;
    for (const call of calls) {
      const id = randomUUID();
      const effect = call.definition?.effect;
      const status = !effect ? "denied" : effect === "write" || effect === "user_input" ? "pending" : "ready";
      this.db.prepare(`
        INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version,
          parameters, status, content, binding, attempt, effect)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, runId, continuation, call.interruptId, call.callId, call.name, call.definition?.version ?? "",
        JSON.stringify(effect ? call.parameters : {}), status, effect ? null : "Tool unavailable or arguments invalid.",
        call.binding ?? null, attempt, effect ?? null);
      if (status === "pending") {
        this.db.prepare(`
          INSERT INTO action_requests (id, kind, status, expires_at) VALUES (?, ?, 'pending', ?)
        `).run(id, effect === "write" ? "approval" : "clarification", expiresAt);
        actions.push(id);
      }
    }
    return actions;
  }

  pause(runId: string): ToolPause | undefined {
    return this.db.get(`${pauseSelect} WHERE run_id = ?`, runId);
  }

  expired(now: number): ToolPause[] {
    return this.db.all(`${pauseSelect} WHERE expires_at <= ? AND ${noLease}`, now);
  }

  lostContinuations(workerId: string): ToolPause[] {
    return this.db.all(`${pauseSelect} WHERE worker_id IS NOT NULL AND worker_id <> ? AND ${noLease}`, workerId);
  }

  hasPauses(): boolean {
    return !!this.db.get("SELECT 1 FROM tool_pauses LIMIT 1");
  }

  calls(pause: ToolPause): ToolCallRecord[] {
    const image = this.images.get(pause.runId);
    return this.db.all<Omit<ToolCallRecord, "parameters" | "image"> & { parameters: string }>(`
      SELECT id, run_id AS runId, interrupt_id AS interruptId, name, version, effect, parameters, status, content, binding
      FROM tool_calls WHERE run_id = ? AND continuation = ?
      AND attempt = (SELECT execution_attempt FROM runs WHERE id = tool_calls.run_id) ORDER BY rowid
    `, pause.runId, pause.continuation).map((row) => ({
      ...row, parameters: JSON.parse(row.parameters) as Record<string, unknown>, image: image?.id === row.id ? image.data : null,
    }));
  }

  rememberImage(runId: string, id: string, data: string): void {
    this.images.set(runId, { id, data });
  }

  clearPause(runId: string): void {
    this.db.prepare("DELETE FROM tool_pauses WHERE run_id = ?").run(runId);
    this.images.delete(runId);
  }

  interrupt(runId: string): void {
    this.db.prepare(`
      UPDATE action_requests SET status = 'expired' WHERE status = 'pending' AND id IN
      (SELECT id FROM tool_calls WHERE run_id = ?)
    `).run(runId);
    this.db.prepare(`
      UPDATE tool_calls SET status = CASE WHEN status = 'executing' THEN 'unknown' ELSE 'denied' END
      WHERE run_id = ? AND status IN ('pending', 'ready', 'executing')
    `).run(runId);
    this.clearPause(runId);
  }

  action(id: string): ActionRequest | undefined {
    const row = this.db.get<ActionRow>(`${actionSelect} WHERE a.id = ?`, id);
    return row && this.decodeAction(row);
  }

  pendingActions(userId: string, runId?: string): ActionRequest[] {
    return this.db.all<ActionRow>(`
      ${actionSelect} WHERE ${subjectManages("r.owner_id")} AND a.status = 'pending' AND (? IS NULL OR r.id = ?)
      ORDER BY a.rowid LIMIT 100
    `, userId, userId, runId ?? null, runId ?? null).map((row) => this.decodeAction(row));
  }

  resolve(action: ActionRequest, resolution: ActionResolution, actorId?: string): ActionRequest {
    const status = resolution.decision === "approve" ? "approved" : resolution.decision === "deny" ? "denied" : "answered";
    this.db.prepare(`UPDATE action_requests SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ?
      WHERE id = ? AND status = 'pending'`)
      .run(status, JSON.stringify(resolution), actorId ?? null, new Date().toISOString(), action.id);
    const toolStatus = resolution.decision === "approve" ? "ready" : resolution.decision === "deny" ? "denied" : "complete";
    const result = resolution.decision === "answer" ? resolution.text
      : resolution.decision === "deny" ? "The user declined this tool call." : null;
    this.db.prepare("UPDATE tool_calls SET status = ?, content = ? WHERE id = ? AND status = 'pending'")
      .run(toolStatus, result, action.id);
    return this.action(action.id)!;
  }

  beginCall(id: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = 'executing' WHERE id = ? AND status = 'ready'").run(id).changes === 1;
  }

  finishCall(id: string, status: "complete" | "failed" | "unknown", content: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = ?, content = ? WHERE id = ? AND status = 'executing'")
      .run(status, content, id).changes === 1;
  }

  registerArtifact(artifact: Artifact): void {
    this.db.prepare(`
      INSERT INTO artifacts (id, run_id, name, media_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(artifact.id, artifact.runId, artifact.name, artifact.mediaType, artifact.size, artifact.createdAt);
  }

  publishArtifact(id: string): boolean {
    return this.db.prepare("UPDATE artifacts SET published = 1 WHERE id = ? AND published = 0").run(id).changes === 1;
  }

  artifact(id: string): Artifact | undefined {
    const row = this.db.get<Artifact>(`${artifactSelect} WHERE a.id = ?`, id);
    return row && { ...row, published: !!row.published };
  }

  artifacts(runId: string, includePrivate: boolean): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} WHERE a.run_id = ? AND (? = 1 OR a.published = 1) ORDER BY a.rowid`,
      runId, Number(includePrivate)).map((item) => ({ ...item, published: !!item.published }));
  }

  groupArtifacts(groupId: string): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} WHERE r.group_id = ? AND a.published = 1 ORDER BY a.rowid DESC LIMIT 100`, groupId)
      .map((item) => ({ ...item, published: true }));
  }

  inputArtifacts(runId: string): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} JOIN run_artifact_inputs input ON input.artifact_id = a.id
      WHERE input.run_id = ? ORDER BY input.rowid`, runId).map((item) => ({ ...item, published: !!item.published }));
  }

  attemptedDelegation(runId: string): boolean {
    return !!this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND name = 'delegate' LIMIT 1", runId);
  }

  hasUnknownCalls(runId: string): boolean {
    return !!this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND status = 'unknown' LIMIT 1", runId);
  }

  hasNonReplayableCalls(runId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls WHERE run_id = ? AND (
      status IN ('executing', 'unknown') OR (effect IS NULL AND name = 'computer_request_takeover')
      OR (status IN ('complete', 'failed') AND (
        effect IS NULL OR effect IN ('write', 'desktop', 'handoff') OR name = 'computer_request_takeover'
      ))
    ) LIMIT 1`, runId);
  }

  hasExecutingCalls(runId: string): boolean {
    return !!this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND status = 'executing' LIMIT 1", runId);
  }

  private decodeAction(row: ActionRow): ActionRequest {
    const { connectionId, expiresAt, parameters, resolution, resolvedBy, resolvedAt, ...action } = row;
    return { ...action, ...(connectionId ? { connectionId } : {}), expiresAt: new Date(expiresAt).toISOString(),
      ...(resolvedBy && resolvedAt ? { resolvedBy, resolvedAt } : {}),
      parameters: JSON.parse(parameters) as Record<string, unknown>,
      resolution: resolution ? JSON.parse(resolution) as ActionResolution : null };
  }
}
