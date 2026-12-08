import { createHash, randomUUID } from "node:crypto";
import type { ActionResolution, Artifact, ToolDefinition, WorkerToolCall } from "@hyperbot/contracts";
import type { ArtifactStore } from "@hyperbot/core";
import type { Sqlite } from "./database.js";

export type SavedArtifact = Artifact & { sha256: string; intermediate?: boolean };
type ArtifactUpload = { id: string; userId: string; appId: string; groupId: string | null };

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
  imageRef: string | null;
  hostApproval?: boolean;
  hostWait?: boolean;
}

export interface PreparedCall extends WorkerToolCall {
  definition?: ToolDefinition;
  binding?: string;
  hostApproval?: boolean;
}

const artifactSelect = `SELECT a.id, a.run_id AS runId, a.name, a.media_type AS mediaType, a.size,
  a.created_at AS createdAt, COALESCE(r.group_id, u.group_id) AS groupId, a.published
  FROM artifacts a LEFT JOIN runs r ON r.id = a.run_id LEFT JOIN artifact_uploads u ON u.artifact_id = a.id`;
const pauseSelect = `SELECT run_id AS runId, continuation, expires_at AS expiresAt, worker_id AS workerId,
  native_execution_id AS nativeExecutionId FROM tool_pauses`;
const noLease = "NOT EXISTS (SELECT 1 FROM run_leases WHERE run_leases.run_id = tool_pauses.run_id)";

export class ToolStore {
  constructor(private db: Sqlite) {}

  loadedSkillBindings(runId: string, attempt: number): string[] {
    return this.db.all<{ binding: string }>(`SELECT DISTINCT binding FROM tool_calls
      WHERE run_id = ? AND attempt = ? AND name = 'read_skill' AND status = 'complete' AND binding IS NOT NULL`,
      runId, attempt).map(row => row.binding);
  }

  searchedMemoryNotes(runId: string, attempt: number): { id: string; text: string; version?: number }[] {
    return this.db.all(`SELECT DISTINCT hit.value ->> '$.id' AS id, hit.value ->> '$.text' AS text,
        hit.value ->> '$.version' AS version
      FROM tool_calls c, json_each(c.memory_refs) hit
      WHERE c.run_id = ? AND c.attempt = ? AND c.status = 'complete' AND c.memory_refs IS NOT NULL`, runId, attempt);
  }

  completedMemoryRevision(runId: string, attempt: number, callId: string, memoryId: string, version: number): boolean {
    return !!this.db.get(`
      SELECT 1 FROM tool_calls WHERE id = ? AND run_id = ? AND attempt = ?
        AND name = 'revise_bot_memory' AND status = 'complete'
        AND json_extract(parameters, '$.memory_id') = ?
        AND json_extract(parameters, '$.expected_version') = ?
    `, callId, runId, attempt, memoryId, version - 1);
  }

  enabled(botId: string): Set<string> {
    return new Set(this.db.all<{ name: string }>("SELECT name FROM bot_tools WHERE bot_id = ?", botId).map(({ name }) => name));
  }

  setEnabled(botId: string, name: string, enabled: boolean): void {
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO bot_tools VALUES (?, ?)").run(botId, name);
    else this.db.prepare("DELETE FROM bot_tools WHERE bot_id = ? AND name = ?").run(botId, name);
  }

  createPause(runId: string, continuation: string, calls: PreparedCall[], expiresAt: number,
              workerId?: string, nativeExecutionId?: string): { id: string; kind: "approval" | "clarification" }[] {
    this.db.prepare("INSERT INTO tool_pauses (run_id, continuation, expires_at, worker_id, native_execution_id) VALUES (?, ?, ?, ?, ?)")
      .run(runId, continuation, expiresAt, workerId ?? null, nativeExecutionId ?? null);
    const actions: { id: string; kind: "approval" | "clarification" }[] = [];
    const attempt = this.db.get<{ attempt: number }>("SELECT execution_attempt AS attempt FROM runs WHERE id = ?", runId)!.attempt;
    for (const call of calls) {
      const id = randomUUID();
      const effect = call.definition?.effect;
      const status = !effect ? "denied" : (effect === "write" && !call.hostApproval) || effect === "user_input" ? "pending" : "ready";
      this.db.prepare(`
        INSERT INTO tool_calls (id, run_id, continuation, interrupt_id, model_call_id, name, version,
          parameters, status, content, binding, attempt, effect, host_approval)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, runId, continuation, call.interruptId, call.callId, call.name, call.definition?.version ?? "",
        JSON.stringify(effect ? call.parameters : {}), status, effect ? null : "Tool unavailable or arguments invalid.",
        call.binding ?? null, attempt, effect ?? null, Number(call.hostApproval === true));
      if (status === "pending") {
        actions.push({ id, kind: effect === "write" ? "approval" : "clarification" });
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
    return this.db.all<Omit<ToolCallRecord, "parameters" | "hostApproval" | "hostWait">
      & { parameters: string; hostApproval: number; hostWait: number }>(`
      SELECT c.id, c.run_id AS runId, c.interrupt_id AS interruptId, c.name, c.version, c.effect,
        c.parameters, c.status, c.content, c.binding, image.digest AS imageRef,
        c.host_approval AS hostApproval, EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = c.id) AS hostWait
      FROM tool_calls c LEFT JOIN tool_result_images image ON image.call_id = c.id
      WHERE c.run_id = ? AND c.continuation = ?
      AND c.attempt = (SELECT execution_attempt FROM runs WHERE id = c.run_id) ORDER BY c.rowid
    `, pause.runId, pause.continuation).map(({ hostApproval, hostWait, ...row }) => ({
      ...row, parameters: JSON.parse(row.parameters) as Record<string, unknown>,
      ...(hostApproval && { hostApproval: true }), ...(hostWait && { hostWait: true }),
    }));
  }

  completedResult(runId: string, id: string): string | undefined {
    return this.db.get<{ content: string }>(`
      SELECT c.content FROM tool_calls c JOIN runs r ON r.id = c.run_id
      WHERE c.id = ? AND c.run_id = ? AND c.attempt = r.execution_attempt AND c.status = 'complete'
    `, id, runId)?.content;
  }

  *completedResultsWithArgument(runId: string, names: readonly string[], argument: string): Iterable<string> {
    if (!names.length) return;
    const placeholders = names.map(() => "?").join(", ");
    const query = this.db.prepare(`SELECT c.content FROM tool_calls c JOIN runs r ON r.id = c.run_id
      WHERE c.run_id = ? AND c.attempt = r.execution_attempt AND c.status = 'complete'
        AND c.name IN (${placeholders}) AND json_type(c.parameters, ?) IS NOT NULL
      ORDER BY c.rowid DESC`);
    for (const row of query.iterate(runId, ...names, "$." + argument)) {
      if (typeof row.content === "string") yield row.content;
    }
  }

  rememberImage(id: string, data: string): void {
    const digest = createHash("sha256").update(data).digest("hex");
    this.db.prepare("INSERT INTO tool_result_images VALUES (?, ?, ?)").run(id, digest, data);
  }

  image(runId: string, attempt: number, digest: string): string | null {
    return this.db.get<{ data: string }>(`SELECT image.data FROM tool_result_images image
      JOIN tool_calls call ON call.id = image.call_id
      WHERE image.digest = ? AND call.run_id = ? AND call.attempt = ? AND call.status = 'complete' LIMIT 1`,
      digest, runId, attempt)?.data ?? null;
  }

  clearPause(runId: string): void {
    this.db.prepare("DELETE FROM tool_pauses WHERE run_id = ?").run(runId);
  }

  interrupt(runId: string): void {
    this.db.prepare(`
      UPDATE tool_calls SET status = CASE WHEN status = 'executing' THEN 'unknown' ELSE 'denied' END
      WHERE run_id = ? AND status IN ('pending', 'ready', 'executing')
    `).run(runId);
    this.clearPause(runId);
    this.db.prepare("DELETE FROM tool_result_images WHERE call_id IN (SELECT id FROM tool_calls WHERE run_id = ?)").run(runId);
  }

  answerCall(id: string, resolution: ActionResolution): boolean {
    const toolStatus = resolution.decision === "approve" ? "ready" : resolution.decision === "deny" ? "denied" : "complete";
    const result = resolution.decision === "answer" ? resolution.text
      : resolution.decision === "deny" ? "The user declined this tool call." : null;
    return this.db.prepare("UPDATE tool_calls SET status = ?, content = ? WHERE id = ? AND status = 'pending'")
      .run(toolStatus, result, id).changes === 1;
  }

  beginCall(id: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = 'executing' WHERE id = ? AND status = 'ready'").run(id).changes === 1;
  }

  denyUnstartedCall(id: string, content: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = 'denied', content = ? WHERE id = ? AND status = 'ready'")
      .run(content, id).changes === 1;
  }

  finishCall(id: string, status: "complete" | "failed" | "unknown", content: string): boolean {
    return this.db.prepare("UPDATE tool_calls SET status = ?, content = ? WHERE id = ? AND status = 'executing'")
      .run(status, content, id).changes === 1;
  }

  registerArtifact(artifact: Artifact & { intermediate?: boolean }, sha256?: string): void {
    this.db.prepare(`
      INSERT INTO artifacts (id, run_id, name, media_type, size, created_at, intermediate) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(artifact.id, artifact.runId, artifact.name, artifact.mediaType, artifact.size, artifact.createdAt, Number(!!artifact.intermediate));
    if (sha256) this.db.prepare("INSERT INTO artifact_digests VALUES (?, ?)").run(artifact.id, sha256);
  }

  recordUpload(artifact: SavedArtifact, userId: string, appId: string | null, key: string): void {
    this.registerArtifact(artifact, artifact.sha256);
    this.db.prepare("INSERT INTO artifact_uploads VALUES (?, ?, ?, ?, ?)").run(artifact.id, userId, appId ?? "", key, artifact.groupId);
  }

  uploadOwner(id: string): ArtifactUpload | undefined {
    return this.db.get<ArtifactUpload>(`SELECT artifact_id AS id, owner_id AS userId, application_id AS appId, group_id AS groupId
      FROM artifact_uploads WHERE artifact_id = ?`, id);
  }

  uploadReceipt(userId: string, appId: string | null, key: string) {
    return this.db.get<{ id: string; sha256: string }>(`SELECT u.artifact_id AS id, d.sha256
      FROM artifact_uploads u JOIN artifact_digests d ON d.artifact_id = u.artifact_id
      WHERE u.owner_id = ? AND u.application_id = ? AND u.request_key = ?`, userId, appId ?? "", key);
  }

  readContent(storage: ArtifactStore, { id, size }: Pick<Artifact, "id" | "size">): Uint8Array | undefined {
    try {
      const bytes = storage.read(id);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) return undefined;
      const saved = this.db.get<{ sha256: string }>("SELECT sha256 FROM artifact_digests WHERE artifact_id = ?", id);
      return !saved || createHash("sha256").update(bytes).digest("hex") === saved.sha256 ? bytes : undefined;
    } catch {
      return undefined;
    }
  }

  publishArtifact(id: string): boolean {
    return this.db.prepare("UPDATE artifacts SET published = 1 WHERE id = ? AND published = 0 AND intermediate = 0").run(id).changes === 1;
  }

  artifact(id: string): Artifact | undefined {
    const row = this.db.get<Artifact>(`${artifactSelect} WHERE a.id = ? AND a.intermediate = 0`, id);
    return row && { ...row, published: !!row.published };
  }

  artifacts(runId: string, includePrivate: boolean, includeIntermediate = false): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} WHERE a.run_id = ? AND (? = 1 OR a.intermediate = 0) AND (? = 1 OR a.published = 1) ORDER BY a.rowid`,
      runId, Number(includeIntermediate), Number(includePrivate)).map((item) => ({ ...item, published: !!item.published }));
  }

  groupArtifacts(groupId: string): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} WHERE COALESCE(r.group_id, u.group_id) = ? AND a.published = 1 ORDER BY a.rowid DESC LIMIT 100`, groupId)
      .map((item) => ({ ...item, published: true }));
  }

  inputArtifacts(runId: string): Artifact[] {
    return this.db.all<Artifact>(`${artifactSelect} JOIN run_artifact_inputs input ON input.artifact_id = a.id
      WHERE input.run_id = ? ORDER BY input.rowid`, runId).map((item) => ({ ...item, published: !!item.published }));
  }

  attemptedDelegation(runId: string): boolean {
    return !!this.db.get("SELECT 1 FROM tool_calls WHERE run_id = ? AND name = 'delegate' LIMIT 1", runId);
  }

  delegationPublicReply(runId: string): string | undefined {
    const call = this.db.get<{ text: string }>(`SELECT json_extract(parameters, '$.public_reply') AS text
      FROM tool_calls WHERE run_id = ? AND name = 'delegate' AND status = 'complete'
      AND json_type(parameters, '$.public_reply') = 'text' LIMIT 1`, runId);
    return call?.text.trim().toWellFormed();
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
    return !!this.db.get(`SELECT 1 FROM tool_calls c WHERE run_id = ? AND status = 'executing'
      AND NOT EXISTS (SELECT 1 FROM subagent_tasks s WHERE s.wait_call = c.id)
      AND NOT EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = c.id AND w.cancelled = 0) LIMIT 1`, runId);
  }

  hasUnconfirmedSideEffects(runId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM tool_calls WHERE run_id = ? AND status IN ('executing', 'unknown')
      AND (effect IS NULL OR effect IN ('write', 'desktop'))
      AND NOT EXISTS (SELECT 1 FROM host_tool_waits w WHERE w.call_id = tool_calls.id AND w.kind = 'approval') LIMIT 1`, runId);
  }

}
