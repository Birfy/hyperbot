import type { FastifyInstance, FastifyRequest } from "fastify";
import { isObject, type ComposioProvider, type VerifiedTriggerEvent } from "./composio.js";
import { field, issue, value } from "./http.js";
import type { Store } from "./store.js";
import { featureUnavailable } from "./features.js";
import { payloadDigest, webhookInput } from "./webhooks.js";

export function registerConnectorTriggerApi(app: FastifyInstance, store: Store, connector: ComposioProvider, wake: () => void) {
  const secret = connector.webhookSecret;
  if (!secret) return;
  const { connectorTriggers } = store;
  const allowed = ({ principal }: FastifyRequest) => principal.scopes.includes("connections") && principal.scopes.includes("bots");

  app.get("/v1/connector-triggers", async (request, reply) => {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    return connectorTriggers.list(request.principal.userId, request.principal.scopes.includes("groups"));
  });

  app.post("/v1/connector-triggers", async (request, reply) => {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    const { body, principal } = request;
    const connectionId = field(body, "connectionId", 64);
    const botId = field(body, "botId", 64);
    const name = field(body, "name", 100);
    const trigger = field(body, "trigger", 64);
    const instruction = field(body, "instruction", 8_000);
    const groupId = field(body, "groupId", 64);
    const handoffBotId = field(body, "handoffBotId", 64);
    const triggerConfig = value(body, "triggerConfig");
    const payloadFields = value(body, "payloadFields") ?? [];
    if (!connectionId || !botId || !name || !trigger || !instruction || !isObject(triggerConfig)
      || (value(body, "groupId") !== undefined && !groupId)
      || (value(body, "handoffBotId") !== undefined && (!handoffBotId || !groupId || handoffBotId === botId))
      || !Array.isArray(payloadFields) || payloadFields.length > 24
      || !payloadFields.every((item): item is string => typeof item === "string" && /^[\p{L}_][\p{L}\p{N}_.-]{0,63}$/u.test(item))) {
      return issue(reply, 400, "invalid_connector_trigger");
    }
    const account = store.connections.account(connectionId);
    if (!account || account.userId !== principal.userId || account.status !== "active") {
      return issue(reply, 404, "connection_not_found");
    }
    const config = connector.policy.get(account.toolkit);
    if (!config || config.authConfigId !== account.authConfigId || !config.triggers.includes(trigger)) {
      return issue(reply, 404, "connector_trigger_not_allowed");
    }
    const disabled = store.features.destination(groupId, handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    const destinationAvailable = () => store.connections.account(connectionId)?.status === "active"
      && store.access.canUse(principal.appId, "connections")
      && store.canConfigureAutomation(principal, botId, groupId ?? null, handoffBotId ?? null);
    if (!destinationAvailable()) return issue(reply, 404, "automation_destination_unavailable");
    try {
      const remoteId = await connector.transport.createTrigger(account, trigger, triggerConfig, destinationAvailable);
      if (!destinationAvailable()) return issue(reply, 409, "connector_trigger_unavailable");
      const rule = connectorTriggers.save({
        connectionId, trigger, triggerConfig, name, botId, instruction,
        payloadFields: [...new Set(payloadFields)], groupId, handoffBotId,
      }, principal, remoteId);
      return rule ? reply.code(201).send(rule) : issue(reply, 409, "connector_trigger_conflict");
    } catch {
      return issue(reply, 502, "connector_trigger_unavailable");
    }
  });

  app.delete<{ Params: { id: string } }>("/v1/connector-triggers/:id", async (request, reply) => {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    const rule = connectorTriggers.get(request.params.id);
    if (!rule || rule.userId !== request.principal.userId || (rule.groupId && !request.principal.scopes.includes("groups"))) {
      return issue(reply, 404, "connector_trigger_not_found");
    }
    connectorTriggers.disable(rule.id);
    try {
      await connector.transport.disableTrigger(rule.remoteId);
      return reply.code(204).send();
    } catch {
      return issue(reply, 502, "connector_trigger_disabled_locally");
    }
  });

  app.register(async (ingress) => {
    ingress.removeContentTypeParser("application/json");
    ingress.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    ingress.post<{ Body: Buffer }>("/v1/hooks/composio", { config: { signedWebhook: true }, bodyLimit: 256_000 }, async (request, reply) => {
      const eventId = request.headers["webhook-id"];
      if (typeof eventId !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(eventId) || !Buffer.isBuffer(request.body)) {
        return issue(reply, 400, "invalid_connector_event");
      }
      let event: VerifiedTriggerEvent | undefined;
      try {
        event = await connector.transport.verifyEvent(request.body, request.headers, secret);
      } catch {
        return issue(reply, 401, "invalid_signature");
      }
      if (!event) return reply.code(204).send();
      const rule = connectorTriggers.forRemoteId(event.triggerId);
      if (!rule?.enabled) return reply.code(204).send();
      const account = store.connections.account(rule.connectionId);
      const config = account && connector.policy.get(account.toolkit);
      if (!account || !config || config.authConfigId !== event.authConfigId || !config.triggers.includes(event.triggerSlug)) {
        return reply.code(204).send();
      }
      const disabled = store.features.destination(rule.groupId, rule.handoffBotId);
      if (disabled) return featureUnavailable(reply, disabled);
      const input = webhookInput(rule.instruction, rule.payloadFields, event.payload);
      if (!input) return issue(reply, 422, "invalid_webhook_input");
      const result = store.fireConnectorEvent(rule, event, eventId, payloadDigest(request.body), input);
      if (result === "unavailable") return reply.code(204).send();
      if (result === "conflict") return issue(reply, 409, "webhook_event_conflict");
      wake();
      return reply.code(result.duplicate ? 200 : 202).send(result);
    });
  });
}
