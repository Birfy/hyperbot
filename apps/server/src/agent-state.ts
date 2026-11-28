import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AgentHostGrant } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";
import type { ClaimedRun, Store } from "./store.js";
import { value } from "./http.js";

declare module "fastify" {
  interface FastifyContextConfig { agentStateCallback?: boolean }
}

export class InvalidAgentState extends Error {}
export class AgentStateConflict extends Error {}

export const agentStateEndpoint = "/internal/v1/agent-state";
const eventTypes = new Set(["participation.decided", "execution.started", "progress.updated", "reply.delta", "model.completed",
  "tool.intent", "tool.completed", "window.switched", "output.proposed", "execution.paused", "execution.final"]);

function identifier(input: unknown): string {
  if (typeof input !== "string" || !/^[A-Za-z0-9_.:\-]{1,128}$/.test(input)) throw new InvalidAgentState();
  return input;
}

function asRecord(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new InvalidAgentState();
  return input as Record<string, unknown>;
}

function encoded(input: unknown, maximum: number): string {
  const json = JSON.stringify(input);
  if (!json || Buffer.byteLength(json) > maximum) throw new InvalidAgentState();
  return json;
}

export class AgentState {
  constructor(private db: Sqlite) {}

  apply(run: ClaimedRun, request: unknown): unknown {
    switch (value(request, "operation")) {
      case "record": return this.record(run, asRecord(value(request, "event")));
      case "read": return this.events(run.id, identifier(value(request, "executionId")));
      case "admit": return this.admit(run, identifier(value(request, "modelCallId")));
      case "report": return this.report(run, identifier(value(request, "modelCallId")), asRecord(value(request, "usage")));
      case "get": case "put": case "reserve": case "scan": case "delete": case "deletePrefix":
        return this.window(run, asRecord(request));
      default: throw new InvalidAgentState();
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

  hasPause(run: Pick<ClaimedRun, "id" | "botId" | "attempt">, executionId: string): boolean {
    const key = `pa:${run.botId}:${run.id}:state`;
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

  private record(run: ClaimedRun, event: Record<string, unknown>): null {
    const { event_id, event_type, local_seq, payload } = event;
    if (typeof local_seq !== "number" || !Number.isSafeInteger(local_seq) || local_seq < 1
      || typeof event_type !== "string" || !eventTypes.has(event_type) || event.schema_version !== 1) throw new InvalidAgentState();
    const identity = { agent_id: run.botId, execution_id: run.leaseId, local_seq, namespace_id: "hyperbot",
      request_id: run.id, session_id: run.id, source_ref: run.id };
    const id = "evt_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    if (event_id !== id || Object.entries(identity).some(([field, expected]) => event[field] !== expected)) throw new InvalidAgentState();
    const json = encoded(event, 262_144);
    const prior = this.db.get<{ proposal: string }>("SELECT proposal FROM agent_events WHERE event_id = ?", id);
    if (prior) {
      if (prior.proposal !== json) throw new AgentStateConflict();
      return null;
    }
    if (event_type === "execution.final") {
      if (this.db.get("SELECT 1 FROM agent_events WHERE run_id = ? AND execution_id = ? AND type = 'execution.final'", run.id, run.leaseId)) {
        throw new AgentStateConflict();
      }
      if (value(payload, "status") === "completed") {
        const state = this.db.get(`SELECT 1 FROM agent_windows WHERE run_id = ? AND attempt = ? AND key = ?
          AND (expires_at IS NULL OR expires_at > ?)`, run.id, run.attempt ?? 0, `pa:${run.botId}:${run.id}:state`, Date.now());
        if (!state || !this.replyForOutputs(run, run.leaseId, value(payload, "output_refs"))) throw new AgentStateConflict();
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
    if (!existing || (existing.usage !== null && existing.usage !== json)) throw new AgentStateConflict();
    this.db.prepare("UPDATE agent_model_calls SET usage = ? WHERE run_id = ? AND execution_id = ? AND call_id = ?")
      .run(json, run.id, run.leaseId, callId);
    return null;
  }

  private window(run: ClaimedRun, request: Record<string, unknown>): unknown {
    const key = typeof request.key === "string" && request.key.length <= 512 ? request.key : "";
    if (!key.startsWith(`pa:${run.botId}:${run.id}:`)) throw new InvalidAgentState();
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
        const data = asRecord(request.data);
        if ((data.encoding !== "text" && data.encoding !== "base64") || typeof data.data !== "string") throw new InvalidAgentState();
        const ttl = request.expiresIn;
        if (ttl != null && (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400)) throw new InvalidAgentState();
        const onConflict = request.operation === "put" ? "UPDATE SET value = excluded.value, expires_at = excluded.expires_at" : "NOTHING";
        const result = this.db.prepare(`INSERT INTO agent_windows VALUES (?, ?, ?, ?, ?) ON CONFLICT DO ${onConflict}`)
          .run(...identity, key, encoded({ encoding: data.encoding, data: data.data }, 1_500_000), ttl == null ? null : Date.now() + ttl * 1_000);
        return result.changes === 1;
      }
      default: throw new InvalidAgentState();
    }
  }
}

export class AgentStateBridge {
  private readonly grants = new Map<string, ClaimedRun>();

  constructor(private store: Store, private address: () => AddressInfo | string | null) {}

  ready(): boolean { return this.address() !== null; }

  open(run: ClaimedRun, principalId: string): { grant: AgentHostGrant; close(): void } {
    const address = this.address();
    if (!address || typeof address === "string") throw new Error("Agent state bridge requires a loopback listener");
    const principal = this.store.access.getUser(principalId);
    const receivedAt = this.store.runCreatedAt(run.id);
    if (!principal || !receivedAt) throw new Error("Agent source is unavailable");
    const token = randomBytes(32).toString("hex");
    this.grants.set(token, run);
    const url = `http://127.0.0.1:${address.port}${agentStateEndpoint}`;
    const grant = { url, token, executionId: run.leaseId, principalId, principalName: principal.name, receivedAt,
      ...(run.groupId ? { groupId: run.groupId } : {}) };
    return { grant, close: () => { this.grants.delete(token); } };
  }

  apply(authorization: string | undefined, body: unknown): unknown {
    const run = authorization?.startsWith("Bearer ") && this.grants.get(authorization.slice(7));
    return run ? this.store.agentStateOperation(run, body) : undefined;
  }
}
