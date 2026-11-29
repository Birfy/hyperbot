import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { WebhookIngress } from "@hyperbot/core";
import { field, issue, requestKey, value } from "./http.js";
import type { RuntimeStore } from "@hyperbot/persistence";
import { featureUnavailable } from "./features.js";
import { parseAutomationDestination } from "./automation-destination.js";
import { isWebhookEventId } from "@hyperbot/automation";
import { payloadDigest, webhookInput, withWebhookVerification } from "@hyperbot/persistence/webhooks";

declare module "fastify" {
  interface FastifyContextConfig { signedWebhook?: boolean }
}

const payloadFieldPattern = /^[\p{L}_][\p{L}\p{N}_.-]{0,63}$/u;

export function registerWebhookApi(app: FastifyInstance, store: RuntimeStore, wake: () => void, verifier: WebhookIngress,
                                   stopping: AbortSignal) {
  const { webhooks } = store;
  app.get<{ Querystring: { includeLatest?: string } }>("/v1/webhooks", async ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const rules = webhooks.list(principal.userId, principal.scopes.includes("groups"));
    return query.includeLatest === "1" ? store.withLatestAutomation("webhook", rules, principal) : rules;
  });

  app.get<{ Params: { id: string } }>("/v1/webhooks/:id/history", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    if (!webhooks.owns(params.id, principal.userId, principal.scopes.includes("groups"))) {
      return issue(reply, 404, "webhook_not_found");
    }
    return store.automationDeliveries("webhook", params.id, principal);
  });

  async function create({ body, principal, headers }: Pick<FastifyRequest, "body" | "principal" | "headers">, reply: FastifyReply) {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const botId = field(body, "botId", 64);
    const name = field(body, "name", 100);
    const instruction = field(body, "instruction", 8_000);
    const target = botId && parseAutomationDestination(body, botId);
    const payloadFields = value(body, "payloadFields") ?? [];
    const authentication = value(body, "authentication");
    if (!botId || !name || !instruction || !target
      || (authentication !== undefined && authentication !== "hmac-sha256" && authentication !== "bearer")
      || !Array.isArray(payloadFields) || payloadFields.length > 24
      || !payloadFields.every((item): item is string => typeof item === "string" && payloadFieldPattern.test(item))) {
      return issue(reply, 400, "invalid_webhook_rule");
    }
    const disabled = store.features.destination(target.groupId, target.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (!store.canConfigureAutomation(principal, botId, target)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    if (authentication === "bearer" && !verifier.verifyBearer) return issue(reply, 503, "webhook_authentication_unavailable");
    const registration = webhooks.register({
      name, botId, instruction, authentication, payloadFields: [...new Set(payloadFields)], ...target,
    }, principal, key);
    if (registration === "conflict") return issue(reply, 409, "idempotency_conflict");
    return reply.code("replayed" in registration ? 200 : 201).send(registration);
  }
  app.post("/v1/webhooks", create);

  app.delete<{ Params: { id: string } }>("/v1/webhooks/:id", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    if (!webhooks.disable(params.id, principal.userId, principal.scopes.includes("groups"))) {
      return issue(reply, 404, "webhook_not_found");
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/v1/webhooks/:id/rotate-secret", async ({ params, principal, headers, body }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = headers["idempotency-key"];
    const replacement = value(body, "replacement");
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    if ((key !== undefined || replacement !== undefined)
      && (key === undefined || typeof replacement !== "string" || !/^[a-f0-9]{64}$/.test(replacement))) {
      return issue(reply, 400, "invalid_webhook_rotation");
    }
    const result = webhooks.rotateSecret(params.id, principal,
      key !== undefined && typeof replacement === "string" ? { key, replacement } : undefined);
    if (!result) return issue(reply, 404, "webhook_not_found");
    return typeof result === "string" ? issue(reply, 409, result) : result;
  });

  app.register(async (ingress) => {
    ingress.removeContentTypeParser("application/json");
    ingress.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    ingress.post<{ Params: { id: string }; Body: Buffer }>("/v1/hooks/:id", { config: { signedWebhook: true } }, async (request, reply) => {
      const rule = webhooks.get(request.params.id);
      if (!rule) return issue(reply, 404, "webhook_not_found");
      if (!Buffer.isBuffer(request.body)) return issue(reply, 415, "json_required");
      const eventId = request.headers["x-hyperbot-event-id"];
      const bearer = rule.authentication === "bearer";
      if (!isWebhookEventId(eventId)) {
        return bearer ? issue(reply, 400, "invalid_webhook_event_id") : issue(reply, 401, "invalid_signature");
      }
      const body = Uint8Array.from(request.body);
      const verifyBearer = bearer ? verifier.verifyBearer : undefined;
      if (bearer && !verifyBearer) return issue(reply, 503, "webhook_authentication_unavailable");
      const { "x-hyperbot-timestamp": timestamp, "x-hyperbot-signature": signature } = request.headers;
      try {
        const verified = await withWebhookVerification(reply.raw, stopping, (signal) => verifyBearer
          ? verifyBearer.call(verifier, { secretHash: rule.credential, body, eventId, authorization: request.headers.authorization }, signal)
          : verifier.verify({ secret: rule.credential, body, eventId, timestamp: typeof timestamp === "string" ? timestamp : undefined,
            signature: typeof signature === "string" ? signature : undefined }, signal));
        if (verified !== true) {
          return bearer ? issue(reply.header("WWW-Authenticate", "Bearer"), 401, "invalid_webhook_token") : issue(reply, 401, "invalid_signature");
        }
      } catch {
        return issue(reply, 503, stopping.aborted ? "server_shutting_down" : "webhook_verifier_unavailable");
      }
      if (reply.raw.destroyed) return reply;
      if (stopping.aborted) return issue(reply, 503, "server_shutting_down");
      const disabled = store.features.destination(rule.groupId, rule.handoffBotId);
      if (disabled) return featureUnavailable(reply, disabled);
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(request.body));
      } catch {
        return issue(reply, 400, "invalid_json");
      }
      const input = webhookInput(rule.instruction, rule.payloadFields, payload);
      if (!input) return issue(reply, 422, "invalid_webhook_input");
      const result = store.fireWebhook(rule, eventId, payloadDigest(request.body), input);
      if (result === "conflict") return issue(reply, 409, "webhook_event_conflict");
      if (result === "unavailable") return issue(reply, 404, "webhook_not_found");
      wake();
      return reply.code(result.duplicate ? 200 : 202).send(result);
    });
  });
  return create;
}
