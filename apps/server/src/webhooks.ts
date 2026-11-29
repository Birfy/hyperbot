import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import { withDeadline } from "./async.js";
import type { WebhookAuthentication, WebhookCreation, WebhookRegistration, WebhookRule, WebhookSpec } from "@hyperbot/contracts";
import type { WebhookIngress } from "@hyperbot/core";
import type { Principal } from "./access.js";
import type { Sqlite } from "./database.js";

export type WebhookRecord = WebhookRule & { userId: string; appId: string | null; credential: string; authentication: WebhookAuthentication };
type RuleRow = Omit<WebhookRecord, "payloadFields" | "enabled"> & { payloadFields: string; enabled: number };
type PublicRuleRow = Omit<RuleRow, "userId" | "appId" | "credential">;
const publicRuleColumns = `id, name, bot_id AS botId,
  conversation_id AS conversationId, group_id AS groupId, handoff_bot_id AS handoffBotId, instruction, payload_fields AS payloadFields,
  authentication, enabled`;
const ruleColumns = `${publicRuleColumns}, owner_id AS userId, application_id AS appId, secret AS credential`;

interface Delivery { runId: string; payloadHash: string }

function publicRule({ enabled, payloadFields, ...rule }: PublicRuleRow): WebhookRule {
  return { ...rule, enabled: !!enabled, payloadFields: JSON.parse(payloadFields) as string[] };
}

export class WebhookStore {
  constructor(private db: Sqlite) {}

  create(spec: WebhookSpec, principal: Principal): WebhookRegistration {
    const rule = {
      id: randomUUID(), name: spec.name, botId: spec.botId, instruction: spec.instruction,
      conversationId: spec.conversationId ?? null, groupId: spec.groupId ?? null, handoffBotId: spec.handoffBotId ?? null,
      payloadFields: spec.payloadFields ?? [], enabled: true, authentication: spec.authentication ?? "hmac-sha256",
    };
    const secret = randomBytes(32).toString("hex");
    this.db.prepare(`
      INSERT INTO webhooks (id, owner_id, application_id, name, bot_id, conversation_id, group_id, handoff_bot_id,
        instruction, payload_fields, secret, authentication)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(rule.id, principal.userId, principal.appId, rule.name, rule.botId, rule.conversationId, rule.groupId,
      rule.handoffBotId, rule.instruction, JSON.stringify(rule.payloadFields),
      rule.authentication === "bearer" ? bearerHash(secret) : secret, rule.authentication);
    return { rule, secret };
  }

  register(spec: WebhookSpec, principal: Principal, key?: string): WebhookCreation | "conflict" {
    if (key === undefined) return this.create(spec, principal);
    const scope = principal.appId ?? "";
    const hash = createHash("sha256").update(JSON.stringify([spec.name, spec.botId, spec.instruction, spec.conversationId,
      spec.groupId, spec.handoffBotId, spec.payloadFields ?? [], spec.authentication ?? "hmac-sha256"])).digest("hex");
    return this.db.transaction(() => {
      const receipt = this.db.get<{ webhookId: string; hash: string }>(`
        SELECT webhook_id AS webhookId, request_hash AS hash FROM webhook_creation_requests
        WHERE owner_id = ? AND application_scope = ? AND request_key = ?
      `, principal.userId, scope, key);
      if (receipt) {
        if (receipt.hash !== hash) return "conflict";
        const row = this.db.get<PublicRuleRow>(`SELECT ${publicRuleColumns} FROM webhooks WHERE id = ?`, receipt.webhookId)!;
        return { rule: publicRule(row), replayed: true };
      }
      const registration = this.create(spec, principal);
      this.db.prepare(`INSERT INTO webhook_creation_requests (owner_id, application_scope, request_key, request_hash, webhook_id)
        VALUES (?, ?, ?, ?, ?)`).run(principal.userId, scope, key, hash, registration.rule.id);
      return registration;
    });
  }

  get(id: string): WebhookRecord | undefined {
    const row = this.db.get<RuleRow>(`SELECT ${ruleColumns} FROM webhooks WHERE id = ? AND enabled = 1`, id);
    return row && this.decode(row);
  }

  owns(id: string, userId: string, allowGroups: boolean): boolean {
    return !!this.db.get("SELECT 1 FROM webhooks WHERE id = ? AND owner_id = ? AND (? = 1 OR group_id IS NULL)",
      id, userId, Number(allowGroups));
  }

  list(userId: string, allowGroups: boolean): WebhookRule[] {
    return this.db.all<PublicRuleRow>(`
      SELECT ${publicRuleColumns} FROM webhooks WHERE owner_id = ? AND (? = 1 OR group_id IS NULL) ORDER BY rowid
    `, userId, Number(allowGroups)).map(publicRule);
  }

  disable(id: string, userId: string, allowGroups: boolean): boolean {
    return this.db.prepare(`
      UPDATE webhooks SET enabled = 0 WHERE id = ? AND owner_id = ? AND (? = 1 OR group_id IS NULL)
    `).run(id, userId, Number(allowGroups)).changes === 1;
  }

  rotateSecret(id: string, principal: Principal, rotation?: { key: string; replacement: string }):
  { secret: string } | "idempotency_conflict" | "webhook_rotation_superseded" | "webhook_replacement_used" | undefined {
    return this.db.transaction(() => {
      const rule = this.get(id);
      if (!rule || rule.userId !== principal.userId || (rule.groupId && !principal.scopes.includes("groups"))) return undefined;
      const secret = rotation?.replacement ?? randomBytes(32).toString("hex");
      const digest = bearerHash(secret);
      const credential = rule.authentication === "bearer" ? digest : secret;
      const scope = principal.appId ?? "";
      if (rotation) {
        const receipt = this.db.get<{ digest: string }>(`SELECT replacement_hash AS digest FROM webhook_rotation_requests
          WHERE webhook_id = ? AND application_scope = ? AND request_key = ?`, id, scope, rotation.key);
        if (receipt) {
          if (receipt.digest !== digest) return "idempotency_conflict";
          return rule.credential === credential ? { secret } : "webhook_rotation_superseded";
        }
        if (rule.credential === credential || this.db.get(`SELECT 1 FROM webhook_rotation_requests
          WHERE webhook_id = ? AND replacement_hash = ?`, id, digest)) return "webhook_replacement_used";
        this.db.prepare("INSERT INTO webhook_rotation_requests VALUES (?, ?, ?, ?)").run(id, scope, rotation.key, digest);
      }
      this.db.prepare("UPDATE webhooks SET secret = ? WHERE id = ?").run(credential, id);
      return { secret };
    });
  }

  findDelivery(id: string, eventId: string): Delivery | undefined {
    return this.db.get(`
      SELECT run_id AS runId, payload_hash AS payloadHash FROM webhook_deliveries WHERE webhook_id = ? AND external_id = ?
    `, id, eventId);
  }

  recordDelivery(id: string, eventId: string, payloadHash: string, runId: string): void {
    this.db.prepare("INSERT INTO webhook_deliveries VALUES (?, ?, ?, ?, ?)")
      .run(id, eventId, payloadHash, runId, new Date().toISOString());
  }

  private decode(row: RuleRow): WebhookRecord {
    return { ...row, enabled: !!row.enabled, payloadFields: JSON.parse(row.payloadFields) as string[] };
  }
}

export class WebhookVerificationAborted extends Error {}

export async function withWebhookVerification<T>(response: ServerResponse, stopping: AbortSignal,
                                                 verify: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
  const disconnected = new AbortController();
  const disconnect = () => disconnected.abort();
  response.once("close", disconnect);
  if (response.destroyed) disconnect();
  const signal = AbortSignal.any([stopping, disconnected.signal, AbortSignal.timeout(8_000)]);
  try {
    signal.throwIfAborted();
    const verified = await withDeadline(Promise.resolve(verify(signal)), signal);
    signal.throwIfAborted();
    return verified;
  } catch (error) {
    if (signal.aborted) throw new WebhookVerificationAborted("Webhook verification was aborted", { cause: error });
    throw error;
  } finally {
    response.off("close", disconnect);
  }
}

const eventIdPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const windowSeconds = 300;

export function isWebhookEventId(eventId: unknown): eventId is string {
  return typeof eventId === "string" && eventIdPattern.test(eventId);
}

export const nativeWebhookIngress: WebhookIngress = {
  verify: ({ secret, body, eventId, timestamp, signature }) => verifyWebhook(secret, body, eventId, timestamp, signature),
  verifyBearer: ({ secretHash, authorization }) => {
    const match = authorization?.match(/^Bearer ([a-f0-9]{64})$/i);
    return !!match && /^[a-f0-9]{64}$/.test(secretHash)
      && timingSafeEqual(Buffer.from(bearerHash(match[1]), "hex"), Buffer.from(secretHash, "hex"));
  },
};

function bearerHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function verifyWebhook(secret: string, raw: Uint8Array, eventId: unknown, timestamp: unknown, signature: unknown,
                              nowSeconds = Math.floor(Date.now() / 1_000)): eventId is string {
  if (!isWebhookEventId(eventId)
    || typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp)
    || typeof signature !== "string" || !/^v1=[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > windowSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}\n${eventId}\n`).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
}

export function webhookInput(instruction: string, fields: string[], body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const selected = Object.fromEntries(fields.filter((key) => Object.hasOwn(body, key))
    .map((key) => [key, Reflect.get(body, key)]));
  if (!Object.keys(selected).length) return instruction;
  const input = JSON.stringify({ instruction, webhook_data: selected });
  return input.length <= 12_000 ? input : undefined;
}

export function payloadDigest(raw: Buffer): string {
  return createHash("sha256").update(raw).digest("hex");
}
