import { randomUUID } from "node:crypto";
import type { Run, RunState, RunSteeringReceipt } from "@hyperbot/contracts";
import type { Sqlite } from "./database.js";

type RecordFields = Omit<RunSteeringReceipt, "status"> & { offeredAt: string | null };
type RunAttempt = Pick<Run, "id" | "attempt" | "state">;
const columns = "id, run_id AS runId, attempt, text, created_at AS createdAt, received_at AS receivedAt, offered_at AS offeredAt";

export function openForSteering(state: RunState): boolean {
  return state === "running" || state === "waiting_user" || state === "waiting_computer";
}

export class RunSteeringStore {
  constructor(private db: Sqlite) {}

  private receipt(row: RecordFields, run: RunAttempt): RunSteeringReceipt {
    const { offeredAt, ...receipt } = row;
    const status = receipt.receivedAt ? "received"
      : receipt.attempt === (run.attempt ?? 0) && (run.state === "queued" || openForSteering(run.state)) ? "pending"
      : offeredAt ? "unconfirmed" : "not_received";
    return { ...receipt, status };
  }

  submit(run: RunAttempt, expectedAttempt: number | undefined, key: string, text: string, available: boolean, allowQueued = false) {
    const attempt = run.attempt ?? 0;
    const existing = this.db.get<RecordFields>(`SELECT ${columns} FROM run_steering WHERE run_id = ? AND request_key = ?`, run.id, key);
    if (existing) {
      return existing.text === text && (expectedAttempt === undefined || existing.attempt === expectedAttempt)
        ? { receipt: this.receipt(existing, run), replayed: true } : "idempotency_conflict";
    }
    if (expectedAttempt !== undefined && expectedAttempt !== attempt) return "run_attempt_changed";
    if (!available || (!openForSteering(run.state) && !(allowQueued && run.state === "queued"))) return "steering_unavailable";
    const count = this.db.get<{ count: number }>("SELECT count(*) AS count FROM run_steering WHERE run_id = ? AND attempt = ?", run.id, attempt);
    if ((count?.count ?? 0) >= 8) return "steering_limit";
    const row: RecordFields = { id: randomUUID(), runId: run.id, attempt, text, createdAt: new Date().toISOString(), offeredAt: null, receivedAt: null };
    this.db.prepare("INSERT INTO run_steering VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)").run(row.id, run.id, attempt, key, text, row.createdAt);
    return { receipt: this.receipt(row, run), replayed: false };
  }

  list(run: RunAttempt, attempt: number): RunSteeringReceipt[] {
    return this.db.all<RecordFields>(`SELECT ${columns} FROM run_steering WHERE run_id = ? AND attempt = ? ORDER BY rowid`, run.id, attempt)
      .map((row) => this.receipt(row, run));
  }

  instructions(run: RunAttempt): { id: string; text: string; received: boolean }[] {
    return this.db.all<{ id: string; text: string; received: number }>(
      "SELECT id, text, received_at IS NOT NULL AS received FROM run_steering WHERE run_id = ? AND attempt = ? ORDER BY rowid",
      run.id, run.attempt ?? 0).map(({ received, ...entry }) => ({ ...entry, received: received === 1 }));
  }

  offer(run: RunAttempt, ids: string[]): null {
    this.db.prepare(`UPDATE run_steering SET offered_at = ? WHERE run_id = ? AND attempt = ?
      AND offered_at IS NULL AND id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), run.id, run.attempt ?? 0, JSON.stringify(ids));
    return null;
  }

  acknowledge(run: RunAttempt, ids: string[]): null {
    this.db.prepare(`UPDATE run_steering SET received_at = ? WHERE run_id = ? AND attempt = ?
      AND offered_at IS NOT NULL AND received_at IS NULL AND id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), run.id, run.attempt ?? 0, JSON.stringify(ids));
    return null;
  }
}
