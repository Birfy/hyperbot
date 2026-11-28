import type { ActionInboxEvent, ActionRequest, ActionResolution } from "@hyperbot/contracts";
import { subjectManages } from "./access.js";
import type { Sqlite } from "./database.js";

type ActionRow = Omit<ActionRequest, "parameters" | "resolution" | "expiresAt" | "connectionId" | "resolvedBy" | "resolvedAt"> & {
  parameters: string; resolution: string | null; expiresAt: number; connectionId: string | null;
  resolvedBy: string | null; resolvedAt: string | null;
};
type PendingAction = { id: string; kind: "approval" | "clarification" };
const actionSelect = `SELECT a.id, c.run_id AS runId, r.bot_id AS botId, c.name AS toolName,
  CASE WHEN c.name = 'computer_request_takeover' THEN 'takeover' ELSE a.kind END AS kind, a.status,
  c.parameters, a.expires_at AS expiresAt, a.resolution, a.resolved_by AS resolvedBy, a.resolved_at AS resolvedAt,
  g.connection_id AS connectionId FROM action_requests a
  JOIN tool_calls c ON c.id = a.id JOIN runs r ON r.id = c.run_id LEFT JOIN connector_grants g ON g.id = c.binding`;
export const actionEventKinds = "kind IN ('action.required', 'action.resolved', 'action.expired')";

function decodeAction(row: ActionRow): ActionRequest {
  const { connectionId, expiresAt, parameters, resolution, resolvedBy, resolvedAt, ...action } = row;
  return { ...action, ...(connectionId ? { connectionId } : {}), expiresAt: new Date(expiresAt).toISOString(),
    ...(resolvedBy && resolvedAt ? { resolvedBy, resolvedAt } : {}),
    parameters: JSON.parse(parameters) as Record<string, unknown>,
    resolution: resolution ? JSON.parse(resolution) as ActionResolution : null };
}

export class ActionInbox {
  constructor(private db: Sqlite) {}

  open({ id, kind }: PendingAction, expiresAt: number): void {
    this.db.prepare("INSERT INTO action_requests (id, kind, status, expires_at) VALUES (?, ?, 'pending', ?)")
      .run(id, kind, expiresAt);
  }

  get(id: string): ActionRequest | undefined {
    const row = this.db.get<ActionRow>(`${actionSelect} WHERE a.id = ?`, id);
    return row && decodeAction(row);
  }

  pending(userId: string, now: number, allowed: (runId: string) => boolean, runId?: string): ActionRequest[] {
    const rows = this.db.prepare(`
      ${actionSelect} WHERE ${subjectManages("r.owner_id")} AND a.status = 'pending' AND a.expires_at > ?
      AND (? IS NULL OR r.id = ?) ORDER BY a.rowid
    `).iterate(userId, userId, now, runId ?? null, runId ?? null) as Iterable<ActionRow>;
    const items: ActionRequest[] = [];
    for (const row of rows) {
      if (allowed(row.runId)) items.push(decodeAction(row));
      if (items.length === 100) break;
    }
    return items;
  }

  resolve(id: string, resolution: ActionResolution, actorId?: string): boolean {
    const status = resolution.decision === "approve" ? "approved" : resolution.decision === "deny" ? "denied" : "answered";
    return this.db.prepare(`UPDATE action_requests SET status = ?, resolution = ?, resolved_by = ?, resolved_at = ?
      WHERE id = ? AND status = 'pending'`)
      .run(status, JSON.stringify(resolution), actorId ?? null, new Date().toISOString(), id).changes === 1;
  }

  expire(runId: string): string[] {
    return this.db.all<{ id: string }>(`
      UPDATE action_requests SET status = 'expired' WHERE status = 'pending' AND id IN
      (SELECT id FROM tool_calls WHERE run_id = ?) RETURNING id
    `, runId).map(({ id }) => id);
  }

  cursor(): number {
    return this.db.get<{ id: number }>(`SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE ${actionEventKinds}`)!.id;
  }

  events(userId: string, cursor: number, allowed: (runId: string) => boolean): { events: ActionInboxEvent[]; scanned: number } {
    const rows = this.db.prepare(`
      SELECT e.id, e.kind AS type, e.run_id AS runId, e.reference_id AS actionId, e.at
      FROM events e JOIN runs r ON r.id = e.run_id
      WHERE ${actionEventKinds} AND e.id > ? AND ${subjectManages("r.owner_id")}
      ORDER BY e.id
    `).iterate(cursor, userId, userId) as Iterable<ActionInboxEvent>;
    const events: ActionInboxEvent[] = [];
    let scanned = cursor;
    for (const row of rows) {
      scanned = row.id;
      if (allowed(row.runId)) events.push(row);
      if (events.length === 100) break;
    }
    return { events, scanned };
  }
}
