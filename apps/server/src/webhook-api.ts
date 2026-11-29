import type { FastifyInstance } from "fastify";
import type { WebhookIngress } from "@hyperbot/core";
import { field, issue, value } from "./http.js";
import { withDeadline } from "./async.js";
import type { Store } from "./store.js";
import { featureUnavailable } from "./features.js";
import { parseAutomationDestination } from "./automation-destination.js";
import { isWebhookEventId, payloadDigest, webhookInput } from "./webhooks.js";

declare module "fastify" {
  interface FastifyContextConfig { signedWebhook?: boolean }
}

const payloadFieldPattern = /^[\p{L}_][\p{L}\p{N}_.-]{0,63}$/u;

export function registerWebhookApi(app: FastifyInstance, store: Store, wake: () => void, verifier: WebhookIngress,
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

  app.post("/v1/webhooks", async ({ body, principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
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
    return reply.code(201).send(webhooks.create({
      name, botId, instruction, authentication, payloadFields: [...new Set(payloadFields)], ...target,
    }, principal));
  });

  app.delete<{ Params: { id: string } }>("/v1/webhooks/:id", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    if (!webhooks.disable(params.id, principal.userId, principal.scopes.includes("groups"))) {
      return issue(reply, 404, "webhook_not_found");
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/v1/webhooks/:id/rotate-secret", async ({ params, principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const secret = webhooks.rotateSecret(params.id, principal.userId, principal.scopes.includes("groups"));
    return secret ? { secret } : issue(reply, 404, "webhook_not_found");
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
      const disconnected = new AbortController();
      const disconnect = () => disconnected.abort();
      reply.raw.once("close", disconnect);
      if (reply.raw.destroyed) disconnect();
      const signal = AbortSignal.any([stopping, disconnected.signal, AbortSignal.timeout(8_000)]);
      try {
        signal.throwIfAborted();
        let verification: boolean | Promise<boolean>;
        if (bearer) {
          if (!verifier.verifyBearer) return issue(reply, 503, "webhook_authentication_unavailable");
          verification = verifier.verifyBearer({ secretHash: rule.credential, body, eventId, authorization: request.headers.authorization }, signal);
        } else {
          const timestamp = request.headers["x-hyperbot-timestamp"];
          const signature = request.headers["x-hyperbot-signature"];
          verification = verifier.verify({ secret: rule.credential, body, eventId, timestamp: typeof timestamp === "string" ? timestamp : undefined,
            signature: typeof signature === "string" ? signature : undefined }, signal);
        }
        const verified = await withDeadline(Promise.resolve(verification), signal);
        signal.throwIfAborted();
        if (verified !== true) {
          return bearer ? issue(reply.header("WWW-Authenticate", "Bearer"), 401, "invalid_webhook_token") : issue(reply, 401, "invalid_signature");
        }
      } catch {
        return issue(reply, 503, stopping.aborted ? "server_shutting_down" : "webhook_verifier_unavailable");
      } finally {
        reply.raw.off("close", disconnect);
      }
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
}
