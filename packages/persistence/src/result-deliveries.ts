import { randomUUID } from "node:crypto";
import type { ResultDelivery } from "@hyperbot/contracts";
import type { ResultPublication, ResultPublisher } from "@hyperbot/core";
import type { Sqlite } from "./database.js";

type ResultPayload = Omit<Extract<ResultPublication, { kind: "message" }>, "delivery">
  | Omit<Extract<ResultPublication, { kind: "artifact" }>, "delivery">;
type DeliveryRow = Omit<ResultDelivery, "status" | "publisher"> & { publisherId: string | null; publisherVersion: string | null };

const select = `SELECT d.id, d.run_id AS runId, d.group_id AS groupId, d.artifact_id AS artifactId,
  d.created_at AS createdAt, d.message_id AS messageId, d.published_at AS publishedAt,
  COALESCE(a.attempt, 0) AS attempts, a.publisher_id AS publisherId, a.publisher_version AS publisherVersion
  FROM group_result_deliveries d LEFT JOIN group_result_attempts a ON a.delivery_id = d.id
  AND a.attempt = (SELECT MAX(attempt) FROM group_result_attempts WHERE delivery_id = d.id)`;

function view({ publisherId, publisherVersion, ...delivery }: DeliveryRow): ResultDelivery {
  return { ...delivery, status: delivery.messageId ? "published" : "pending",
    publisher: publisherId && publisherVersion ? { id: publisherId, version: publisherVersion } : null };
}

export class NativeGroupPublisher implements ResultPublisher {
  readonly id = "native-group";
  readonly version = "1";

  publish(_publication: Readonly<ResultPublication>, commit: () => string): string {
    return commit();
  }
}

export class ResultDeliveries {
  private readonly publisherId: string;
  private readonly publisherVersion: string;

  constructor(private db: Sqlite, private publisher: ResultPublisher) {
    const identity = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
    if (typeof publisher.id !== "string" || typeof publisher.version !== "string" || typeof publisher.publish !== "function"
      || !identity.test(publisher.id) || !identity.test(publisher.version)) {
      throw new Error("Result publisher requires a stable ID, version and publish implementation");
    }
    this.publisherId = publisher.id;
    this.publisherVersion = publisher.version;
  }

  list(runId: string): ResultDelivery[] {
    return this.db.all<DeliveryRow>(`${select} WHERE d.run_id = ? ORDER BY d.rowid`, runId).map(view);
  }

  pendingInGroup(groupId: string, ownerId: string, runIds: readonly string[]): ResultDelivery[] {
    if (!runIds.length) return [];
    return this.db.all<DeliveryRow>(`${select} JOIN runs r ON r.id = d.run_id
      WHERE d.group_id = ? AND r.owner_id = ? AND d.message_id IS NULL
      AND d.run_id IN (SELECT value FROM json_each(?)) ORDER BY d.rowid`, groupId, ownerId, JSON.stringify(runIds)).map(view);
  }

  get(runId: string, id: string): ResultDelivery | undefined {
    const row = this.db.get<DeliveryRow>(`${select} WHERE d.run_id = ? AND d.id = ?`, runId, id);
    return row && view(row);
  }

  prepare(runId: string, groupId: string, artifactId: string | null): ResultDelivery {
    this.db.prepare(`INSERT INTO group_result_deliveries (id, run_id, group_id, artifact_id, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(randomUUID(), runId, groupId, artifactId, new Date().toISOString());
    const row = this.db.get<DeliveryRow>(`${select} WHERE d.run_id = ? AND d.group_id = ? AND d.artifact_id IS ?`, runId, groupId, artifactId);
    if (!row) throw new Error("Result delivery reservation is unavailable");
    return view(row);
  }

  /** Called within the host transaction that owns the result and its publication events. */
  attempt(delivery: ResultDelivery, payload: ResultPayload, emit: () => string): ResultDelivery {
    if (delivery.status === "published") return delivery;
    const at = new Date().toISOString();
    let emitted: string | undefined;
    let open = true;
    this.db.exec("SAVEPOINT result_publication");
    try {
      const acknowledged: unknown = this.publisher.publish({ ...structuredClone(payload), delivery: structuredClone(delivery) }, () => {
        if (!open || emitted) throw new Error("Publication sink is closed");
        emitted = emit();
        return emitted;
      });
      if (acknowledged instanceof Promise) void acknowledged.catch(() => {});
      if (!emitted || acknowledged !== emitted) throw new Error("Publisher did not confirm the group message");
      this.db.prepare("UPDATE group_result_deliveries SET message_id = ?, published_at = ? WHERE id = ?")
        .run(emitted, at, delivery.id);
    } catch {
      this.db.exec("ROLLBACK TO result_publication");
      emitted = undefined;
    } finally {
      open = false;
      this.db.exec("RELEASE result_publication");
    }
    this.db.prepare("INSERT INTO group_result_attempts VALUES (?, ?, ?, ?, ?, ?)")
      .run(delivery.id, delivery.attempts + 1, this.publisherId, this.publisherVersion, at, emitted ? "published" : "failed");
    return this.get(delivery.runId, delivery.id)!;
  }
}
