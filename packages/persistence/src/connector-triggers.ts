import { randomUUID } from "node:crypto";
import type { ConnectorTrigger, ConnectorTriggerSpec } from "@hyperbot/contracts";
import type { Principal } from "./access.js";
import type { Sqlite } from "./database.js";

export type ConnectorTriggerRecord = ConnectorTrigger & { userId: string; appId: string | null; remoteId: string; reboundAt: number | null };
type CreationRequest = { key: string; hash: string; retryBinding: string | null; upsertHash: string };
type Row = Omit<ConnectorTriggerRecord, "payloadFields" | "enabled" | "remoteDisable"> & {
  payloadFields: string; enabled: number; disableConfirmed: number;
};
const columns = `id, remote_id AS remoteId, connection_id AS connectionId, owner_id AS userId, application_id AS appId,
  trigger_slug AS trigger, name, bot_id AS botId, conversation_id AS conversationId, group_id AS groupId, handoff_bot_id AS handoffBotId,
  instruction, payload_fields AS payloadFields, enabled,
  (SELECT rebound_at FROM connector_trigger_rebindings WHERE trigger_id = connector_triggers.id) AS reboundAt,
  EXISTS (SELECT 1 FROM connector_trigger_disable_receipts WHERE trigger_id = connector_triggers.id) AS disableConfirmed`;

export class ConnectorTriggerStore {
  constructor(private db: Sqlite) {}

  list(userId: string, allowGroups: boolean): ConnectorTrigger[] {
    return this.db.all<Row>(`
      SELECT ${columns} FROM connector_triggers WHERE owner_id = ? AND (? = 1 OR group_id IS NULL) ORDER BY rowid
    `, userId, Number(allowGroups)).map((row) => this.public(this.decode(row)));
  }

  get(id: string): ConnectorTriggerRecord | undefined {
    const row = this.db.get<Row>(`SELECT ${columns} FROM connector_triggers WHERE id = ?`, id);
    return row && this.decode(row);
  }

  forRemoteId(id: string): ConnectorTriggerRecord | undefined {
    const row = this.db.get<Row>(`SELECT ${columns} FROM connector_triggers WHERE remote_id = ?`, id);
    return row && this.decode(row);
  }

  creationReplay(principal: Principal, { key, hash, retryBinding }: CreationRequest):
    ConnectorTrigger | "conflict" | "superseded" | "outcome_unknown" | undefined {
    const receipt = this.db.get<{ triggerId: string | null; hash: string; retryBinding: string | null; superseded: number }>(`
      SELECT trigger_id AS triggerId, request_hash AS hash, retry_binding AS retryBinding, superseded FROM connector_trigger_creation_requests
      WHERE owner_id = ? AND application_scope = ? AND request_key = ?
    `, principal.userId, principal.appId ?? "", key);
    if (!receipt) return undefined;
    if (receipt.hash !== hash) return "conflict";
    if (receipt.superseded) return "superseded";
    if (receipt.triggerId) return this.public(this.get(receipt.triggerId)!);
    if (!retryBinding || receipt.retryBinding !== retryBinding) return "outcome_unknown";
  }

  reserveCreation(principal: Principal, request: CreationRequest): void {
    this.db.prepare(`INSERT INTO connector_trigger_creation_requests (owner_id, application_scope, request_key, request_hash, retry_binding, upsert_hash)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (owner_id, application_scope, request_key) DO NOTHING`)
      .run(principal.userId, principal.appId ?? "", request.key, request.hash, request.retryBinding, request.upsertHash);
  }

  save(spec: ConnectorTriggerSpec, principal: Principal, remoteId: string,
       { request, upsertHash }: { request?: CreationRequest; upsertHash?: string } = {}): ConnectorTrigger | undefined {
    return this.db.transaction(() => {
      const prior = this.forRemoteId(remoteId);
      if (prior && (prior.enabled || prior.userId !== principal.userId || prior.connectionId !== spec.connectionId)) return undefined;
      const id = prior?.id ?? randomUUID();
      if (prior) {
        this.db.prepare(`
          UPDATE connector_triggers SET application_id = ?, trigger_slug = ?, name = ?, bot_id = ?, conversation_id = ?, group_id = ?,
            handoff_bot_id = ?, instruction = ?, payload_fields = ?, enabled = 1 WHERE id = ?
        `).run(principal.appId, spec.trigger, spec.name, spec.botId, spec.conversationId ?? null, spec.groupId ?? null, spec.handoffBotId ?? null,
          spec.instruction, JSON.stringify(spec.payloadFields ?? []), id);
        this.db.prepare(`INSERT INTO connector_trigger_rebindings (trigger_id, rebound_at) VALUES (?, ?)
          ON CONFLICT (trigger_id) DO UPDATE SET rebound_at = excluded.rebound_at`).run(id, Date.now());
        this.db.prepare("DELETE FROM connector_trigger_disable_receipts WHERE trigger_id = ?").run(id);
        this.db.prepare("UPDATE connector_trigger_creation_requests SET superseded = 1 WHERE trigger_id = ?").run(id);
      } else {
        this.db.prepare(`
          INSERT INTO connector_triggers (id, remote_id, connection_id, owner_id, application_id, trigger_slug,
            name, bot_id, conversation_id, group_id, handoff_bot_id, instruction, payload_fields) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, remoteId, spec.connectionId, principal.userId, principal.appId, spec.trigger, spec.name, spec.botId,
          spec.conversationId ?? null, spec.groupId ?? null, spec.handoffBotId ?? null, spec.instruction, JSON.stringify(spec.payloadFields ?? []));
      }
      if (request) {
        const receipt = this.db.prepare(`UPDATE connector_trigger_creation_requests SET trigger_id = ?
          WHERE owner_id = ? AND application_scope = ? AND request_key = ? AND request_hash = ? AND trigger_id IS NULL`)
          .run(id, principal.userId, principal.appId ?? "", request.key, request.hash);
        if (receipt.changes !== 1) throw new Error("Connector subscription creation receipt no longer matches");
      }
      if (upsertHash) {
        this.db.prepare(`UPDATE connector_trigger_creation_requests SET superseded = 1
          WHERE upsert_hash = ? AND trigger_id IS NULL AND superseded = 0`).run(upsertHash);
      }
      return this.public(this.get(id)!);
    });
  }

  disable(id: string): void {
    this.db.prepare("UPDATE connector_triggers SET enabled = 0 WHERE id = ?").run(id);
  }

  confirmRemoteDisable(id: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO connector_trigger_disable_receipts (trigger_id, confirmed_at)
      SELECT id, ? FROM connector_triggers WHERE id = ? AND enabled = 0
    `).run(new Date().toISOString(), id);
  }

  delivery(id: string, eventId: string): { runId: string; hash: string } | undefined {
    return this.db.get(`
      SELECT run_id AS runId, payload_hash AS hash FROM connector_trigger_deliveries WHERE trigger_id = ? AND event_id = ?
    `, id, eventId);
  }

  record(id: string, eventId: string, hash: string, runId: string): void {
    this.db.prepare("INSERT INTO connector_trigger_deliveries VALUES (?, ?, ?, ?, ?)")
      .run(id, eventId, hash, runId, new Date().toISOString());
  }

  private decode({ disableConfirmed, ...row }: Row): ConnectorTriggerRecord {
    const rule: ConnectorTriggerRecord = { ...row, enabled: !!row.enabled, payloadFields: JSON.parse(row.payloadFields) as string[] };
    if (!rule.enabled) rule.remoteDisable = disableConfirmed ? "confirmed" : "pending";
    return rule;
  }

  private public({ id, connectionId, trigger, name, botId, instruction, payloadFields, conversationId, groupId, handoffBotId,
    enabled, remoteDisable }: ConnectorTriggerRecord): ConnectorTrigger {
    return { id, connectionId, trigger, name, botId, instruction, payloadFields, conversationId, groupId, handoffBotId, enabled,
      ...(remoteDisable ? { remoteDisable } : {}) };
  }
}
