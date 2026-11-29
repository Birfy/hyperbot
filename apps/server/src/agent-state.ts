import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import type { AgentHostGrant, WorkerToolCall } from "@hyperbot/contracts";
import type { PreparedCall } from "./tool-store.js";
import type { Sqlite } from "./database.js";
import type { ClaimedRun, Store } from "./store.js";
import { value } from "./http.js";
import type { AgentHostEvent, AgentHostRequest, AgentHostWindowRequest } from "./worker-protocol.js";

declare module "fastify" {
  interface FastifyContextConfig { agentStateCallback?: boolean }
}

export class InvalidAgentState extends Error {}
export class AgentStateConflict extends Error {}

export const agentStateEndpoint = "/internal/v1/agent-state";

function encoded(input: unknown, maximum: number): string {
  const json = JSON.stringify(input);
  if (!json || Buffer.byteLength(json) > maximum) throw new InvalidAgentState();
  return json;
}

export class AgentState {
  constructor(private db: Sqlite) {}

  apply(run: ClaimedRun, request: Exclude<AgentHostRequest, { operation: "group" | "pause" }>): unknown {
    switch (request.operation) {
      case "record": return this.record(run, request.event);
      case "read": return this.events(run.id, request.executionId);
      case "admit": return this.admit(run, request.modelCallId);
      case "report": return this.report(run, request.modelCallId, request.usage);
      default: return this.window(run, request);
    }
  }

  completedReply(run: Pick<ClaimedRun, "id" | "groupId">, executionId: string): string | undefined {
    const ending = this.db.get<{ proposal: string }>(`
      SELECT proposal FROM agent_events WHERE run_id = ? AND execution_id = ? AND type = 'execution.final'
      ORDER BY local_seq DESC LIMIT 1`, run.id, executionId);
    if (!ending) return undefined;
    const payload = value(JSON.parse(ending.proposal), "payload");
    return value(payload, "status") === "completed" ? this.replyForOutputs(run, executionId, value(payload, "output_refs")) : undefined;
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

  private admit(run: ClaimedRun, callId: string): boolean {
    if (this.db.get("SELECT 1 FROM agent_model_calls WHERE run_id = ? AND execution_id = ? AND call_id = ?", run.id, run.leaseId, callId)) return true;
    const count = this.db.get<{ count: number }>("SELECT count(*) AS count FROM agent_model_calls WHERE run_id = ? AND execution_id = ?",
      run.id, run.leaseId)?.count ?? 0;
    if (count >= 12) return false;
    this.db.prepare("INSERT INTO agent_model_calls VALUES (?, ?, ?, NULL)").run(run.id, run.leaseId, callId);
    return true;
  }

  private report(run: ClaimedRun, callId: string, usage: Record<string, unknown>): null {
    const json = encoded(usage, 4_096);
    const existing = this.db.get<{ usage: string | null }>("SELECT usage FROM agent_model_calls WHERE run_id = ? AND execution_id = ? AND call_id = ?",
      run.id, run.leaseId, callId);
    if (!existing) throw new AgentStateConflict();
    if (existing.usage !== null) {
      if (!isDeepStrictEqual(JSON.parse(existing.usage), usage)) throw new AgentStateConflict();
      return null;
    }
    this.db.prepare("UPDATE agent_model_calls SET usage = ? WHERE run_id = ? AND execution_id = ? AND call_id = ?")
      .run(json, run.id, run.leaseId, callId);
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

export class AgentStateBridge {
  private readonly grants = new Map<string, { run: ClaimedRun; prepare: (tools: WorkerToolCall[]) => PreparedCall[] }>();

  constructor(private store: Store, private address: () => AddressInfo | string | null) {}

  ready(): boolean { return this.address() !== null; }

  open(run: ClaimedRun, principalId: string, prepare: (tools: WorkerToolCall[]) => PreparedCall[]): { grant: AgentHostGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Agent state bridge requires a loopback listener");
    const principal = this.store.access.getUser(principalId);
    const receivedAt = this.store.runCreatedAt(run.id);
    if (!principal || !receivedAt) throw new Error("Agent source is unavailable");
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, { run, prepare });
    const url = `http://127.0.0.1:${address.port}${agentStateEndpoint}`;
    const grant = { url, token, executionId: run.leaseId, sessionId: this.store.nativeAgentSessionId(run), principalId,
      principalName: principal.name, receivedAt,
      ...(run.groupId ? { groupId: run.groupId } : {}) };
    return { grant, close: () => { this.grants.delete(token); } };
  }

  apply(authorization: string | undefined, body: unknown): unknown {
    const grant = authorization?.startsWith("Bearer ") && this.grants.get(authorization.slice(7));
    return grant ? this.store.agentStateOperation(grant.run, body, grant.prepare) : undefined;
  }
}
