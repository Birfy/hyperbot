import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentHostEvent, AgentHostRequest, AgentHostWindowRequest } from "@hyperbot/agent-core";
import type { Sqlite } from "./database.js";
import type { ClaimedRun } from "./store.js";

function value(input: unknown, field: string): unknown {
  return input && typeof input === "object" ? Reflect.get(input, field) : undefined;
}

export class InvalidAgentState extends Error {}
export class AgentStateConflict extends Error {}

function encoded(input: unknown, maximum: number): string {
  const json = JSON.stringify(input);
  if (!json || Buffer.byteLength(json) > maximum) throw new InvalidAgentState();
  return json;
}

export class AgentState {
  constructor(private db: Sqlite) {}

  apply(run: ClaimedRun, request: Exclude<AgentHostRequest, { operation: "group" | "pause" | "toolImage" | "toolSchemas" | "steeringPull" | "steeringOffer" | "steeringAck" | "admit" | "report" }>): unknown {
    switch (request.operation) {
      case "record": return this.record(run, request.event);
      case "read": return this.events(run.id, request.executionId);
      default: return this.window(run, request);
    }
  }

  // User cancellation closes tool and model permissions before the native execution can settle.
  settleCancelled(run: ClaimedRun, request: AgentHostRequest): true | null | undefined {
    if (request.operation === "record" && request.event.event_type === "execution.final"
      && request.event.payload.status === "cancelled" && request.event.payload.output_refs?.length === 0) {
      return this.record(run, request.event);
    }
    if (request.operation !== "put" || request.key !== `pa:${run.botId}:${this.sessionId(run)}:state`
      || request.data.encoding !== "text" || request.expiresIn != null) return undefined;
    let checkpoint: unknown;
    try { checkpoint = JSON.parse(request.data.data); } catch { throw new InvalidAgentState(); }
    const ending = value(checkpoint, "ending");
    if (value(checkpoint, "agent_id") !== run.botId || value(checkpoint, "session_id") !== this.sessionId(run)
      || value(ending, "request_id") !== run.id || value(ending, "execution_id") !== run.leaseId
      || value(ending, "outcome") !== "cancelled" || value(checkpoint, "interruption") !== null
      || !isDeepStrictEqual(value(ending, "output_refs"), [])) return undefined;
    this.window(run, request);
    return true;
  }

  completedReply(run: Pick<ClaimedRun, "id" | "groupId">, executionId: string): string | undefined {
    const ending = this.db.get<{ proposal: string }>(`
      SELECT proposal FROM agent_events WHERE run_id = ? AND execution_id = ? AND type = 'execution.final'
      ORDER BY local_seq DESC LIMIT 1`, run.id, executionId);
    if (!ending) return undefined;
    const payload = value(JSON.parse(ending.proposal), "payload");
    return value(payload, "status") === "completed" ? this.replyForOutputs(run, executionId, value(payload, "output_refs")) : undefined;
  }

  failure(run: Pick<ClaimedRun, "id">, executionId: string): "agent_context_unfit" | "agent_iteration_limit" | undefined {
    const ending = this.db.get<{ proposal: string }>(`
      SELECT proposal FROM agent_events WHERE run_id = ? AND execution_id = ?
        AND type IN ('execution.paused', 'execution.final')
      ORDER BY local_seq DESC LIMIT 1`, run.id, executionId);
    if (!ending) return undefined;
    const event: unknown = JSON.parse(ending.proposal);
    const payload = value(event, "payload");
    if (value(event, "event_type") === "execution.paused") {
      const reason = value(payload, "reason");
      if (reason === "context_unfit") return "agent_context_unfit";
      if (reason === "error" && value(payload, "detail") === "Max iterations reached without completion") {
        return "agent_iteration_limit";
      }
    } else if (value(payload, "status") === "failed"
      && value(payload, "reason") === "Max iterations reached without completion") {
      return "agent_iteration_limit";
    }
  }

  sessionId(run: Pick<ClaimedRun, "id" | "attempt">): string {
    const saved = this.db.get<{ session_id: string | null }>(
      "SELECT session_id FROM agent_requests WHERE run_id = ? AND attempt = ?", run.id, run.attempt ?? 0);
    return saved?.session_id ?? run.id;
  }

  hasPause(run: Pick<ClaimedRun, "id" | "botId" | "attempt">, executionId: string): boolean {
    const key = `pa:${run.botId}:${this.sessionId(run)}:state`;
    const window = this.db.get<{ value: string }>("SELECT value FROM agent_windows WHERE run_id = ? AND attempt = ? AND key = ?",
      run.id, run.attempt ?? 0, key);
    if (!window) return false;
    const data = value(JSON.parse(window.value), "data");
    if (typeof data !== "string") return false;
    try {
      const ending = value(JSON.parse(data), "ending");
      if (value(ending, "execution_id") !== executionId || value(ending, "outcome") !== "awaiting_confirmation") return false;
    } catch { return false; }
    return this.events(run.id, executionId, "execution.paused").some(({ payload }) => value(payload, "reason") === "awaiting_confirmation");
  }

  private events(runId: string, executionId: string, type?: string): Record<string, unknown>[] {
    return this.db.all<{ proposal: string }>(`
      SELECT proposal FROM agent_events WHERE run_id = ? AND execution_id = ?
      AND (? IS NULL OR type = ?) ORDER BY local_seq`, runId, executionId, type ?? null, type ?? null)
      .map(({ proposal }) => JSON.parse(proposal) as Record<string, unknown>);
  }

  private replyForOutputs(run: Pick<ClaimedRun, "id" | "groupId">, executionId: string, refs: unknown): string | undefined {
    if (!Array.isArray(refs) || !refs.length || refs.length > 64 || new Set(refs).size !== refs.length) return undefined;
    const candidates = new Map(this.events(run.id, executionId, "output.proposed").map(({ payload }) => [value(payload, "output_id"), payload]));
    let output = "";
    for (const ref of refs) {
      const candidate = candidates.get(ref);
      const text = value(candidate, "text");
      if (value(candidate, "target_ref") !== (run.groupId ?? run.id)
        || value(candidate, "share_mode") !== "message" || typeof text !== "string") return undefined;
      output += text;
    }
    return output.trim() && output.length <= 64_000 ? output : undefined;
  }

  private record(run: ClaimedRun, event: AgentHostEvent): null {
    const { event_id, event_type, local_seq } = event;
    const identity = { agent_id: run.botId, execution_id: run.leaseId, local_seq, namespace_id: "hyperbot",
      request_id: run.id, session_id: this.sessionId(run), source_ref: run.id };
    const id = "evt_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    if (event_id !== id || Object.entries(identity).some(([field, expected]) => Reflect.get(event, field) !== expected)) throw new InvalidAgentState();
    const json = encoded(event, 262_144);
    const prior = this.db.get<{ proposal: string }>("SELECT proposal FROM agent_events WHERE event_id = ?", id);
    if (prior) {
      if (!isDeepStrictEqual(JSON.parse(prior.proposal), event)) throw new AgentStateConflict();
      return null;
    }
    if (event_type === "execution.final") {
      if (this.db.get("SELECT 1 FROM agent_events WHERE run_id = ? AND execution_id = ? AND type = 'execution.final'", run.id, run.leaseId)) {
        throw new AgentStateConflict();
      }
      if (event.payload.status === "completed") {
        const state = this.db.get(`SELECT 1 FROM agent_windows WHERE run_id = ? AND attempt = ? AND key = ?
          AND (expires_at IS NULL OR expires_at > ?)`, run.id, run.attempt ?? 0, `pa:${run.botId}:${identity.session_id}:state`, Date.now());
        if (!state || !this.replyForOutputs(run, run.leaseId, event.payload.output_refs)) throw new AgentStateConflict();
      }
    }
    this.db.prepare("INSERT INTO agent_events VALUES (?, ?, ?, ?, ?, ?)").run(id, run.id, run.leaseId, local_seq, event_type, json);
    return null;
  }

  private window(run: ClaimedRun, request: AgentHostWindowRequest): unknown {
    const { key } = request;
    if (!key.startsWith(`pa:${run.botId}:${this.sessionId(run)}:`)) throw new InvalidAgentState();
    const identity = [run.id, run.attempt ?? 0] as const;
    const match = "run_id = ? AND attempt = ? AND key = ?";
    const prefix = "run_id = ? AND attempt = ? AND substr(key, 1, length(?)) = ?";
    this.db.prepare("DELETE FROM agent_windows WHERE run_id = ? AND attempt = ? AND expires_at <= ?").run(...identity, Date.now());
    switch (request.operation) {
      case "get": {
        const row = this.db.get<{ value: string }>(`SELECT value FROM agent_windows WHERE ${match}`, ...identity, key);
        return row ? JSON.parse(row.value) : null;
      }
      case "scan": return Object.fromEntries(this.db.all<{ key: string; value: string }>(`SELECT key, value FROM agent_windows WHERE ${prefix}`,
        ...identity, key, key).map((row) => [row.key, JSON.parse(row.value)]));
      case "delete": return Number(this.db.prepare(`DELETE FROM agent_windows WHERE ${match}`).run(...identity, key).changes);
      case "deletePrefix": return Number(this.db.prepare(`DELETE FROM agent_windows WHERE ${prefix}`).run(...identity, key, key).changes);
      case "put": case "reserve": {
        const { data, expiresIn } = request;
        const onConflict = request.operation === "put" ? "UPDATE SET value = excluded.value, expires_at = excluded.expires_at" : "NOTHING";
        const result = this.db.prepare(`INSERT INTO agent_windows VALUES (?, ?, ?, ?, ?) ON CONFLICT DO ${onConflict}`)
          .run(...identity, key, encoded(data, 1_500_000), expiresIn == null ? null : Date.now() + expiresIn * 1_000);
        return result.changes === 1;
      }
    }
  }
}
