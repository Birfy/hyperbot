import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ConnectorGateway, VerifiedTriggerEvent } from "@hyperbot/composio/gateway";
import { field, isObject, issue, requestKey, value } from "./http.js";
import type { RuntimeStore } from "@hyperbot/persistence";
import { featureUnavailable } from "./features.js";
import { parseAutomationDestination } from "./automation-destination.js";
import { payloadDigest, WebhookVerificationAborted, withWebhookVerification } from "@hyperbot/persistence/webhooks";

function requestDigest(input: unknown): string {
  return payloadDigest(Buffer.from(JSON.stringify(input, (_name, entry: unknown) => isObject(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map((field) => [field, entry[field]])) : entry)));
}

export function registerConnectorTriggerApi(app: FastifyInstance, store: RuntimeStore, connector: ConnectorGateway,
                                             wake: () => void, stopping: AbortSignal) {
  const secret = connector.webhookSecret;
  if (!secret) return;
  const { connectorTriggers } = store;
  const changingTriggers = new Set<string>();
  const reboundAt = new Map<string, number>();
  let bindingRevision = 0;
  const allowed = ({ principal }: Pick<FastifyRequest, "principal">) => principal.scopes.includes("connections") && principal.scopes.includes("bots");
  const owned = (id: string, { principal }: FastifyRequest) => {
    const rule = connectorTriggers.get(id);
    return rule?.userId === principal.userId && (!rule.groupId || principal.scopes.includes("groups")) ? rule : undefined;
  };

  app.get<{ Querystring: { includeLatest?: string } }>("/v1/connector-triggers", async (request, reply) => {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    const { principal, query } = request;
    const rules = connectorTriggers.list(principal.userId, principal.scopes.includes("groups"));
    return query.includeLatest === "1" ? store.withLatestAutomation("composio", rules, principal) : rules;
  });

  app.get<{ Params: { id: string } }>("/v1/connector-triggers/:id/history", async (request, reply) => {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    const { id } = request.params;
    if (!owned(id, request)) return issue(reply, 404, "connector_trigger_not_found");
    return store.automationDeliveries("composio", id, request.principal);
  });

  async function create(request: Pick<FastifyRequest, "body" | "principal" | "headers">, reply: FastifyReply) {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    const { body, principal, headers } = request;
    const key = headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const connectionId = field(body, "connectionId", 64);
    const botId = field(body, "botId", 64);
    const name = field(body, "name", 100);
    const trigger = field(body, "trigger", 64);
    const instruction = field(body, "instruction", 8_000);
    const target = botId && parseAutomationDestination(body, botId);
    const triggerConfig = value(body, "triggerConfig");
    const payloadFields = value(body, "payloadFields") ?? [];
    if (!connectionId || !botId || !name || !trigger || !instruction || !isObject(triggerConfig) || !target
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
    const disabled = store.features.destination(target.groupId, target.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    const destinationAvailable = () => store.connections.account(connectionId)?.status === "active"
      && store.access.canUsePrincipal(principal, "connections")
      && store.canConfigureAutomation(principal, botId, target);
    if (!destinationAvailable()) return issue(reply, 404, "automation_destination_unavailable");
    const spec = { connectionId, trigger, triggerConfig, name, botId, instruction, payloadFields: [...new Set(payloadFields)], ...target };
    const upsertHash = requestDigest([connectionId, trigger, triggerConfig]);
    const creation = key === undefined ? undefined : {
      key, hash: requestDigest(spec), retryBinding: connector.triggerUpsertBinding, upsertHash,
    };
    if (creation) {
      const replay = connectorTriggers.creationReplay(principal, creation);
      if (replay === "conflict") return issue(reply, 409, "idempotency_conflict");
      if (replay === "superseded") return issue(reply, 409, "connector_trigger_creation_superseded");
      if (replay === "outcome_unknown") return issue(reply, 409, changingTriggers.has(connectionId)
        ? "connector_trigger_change_in_progress" : "connector_trigger_creation_outcome_unknown");
      if (replay) return reply.code(200).send(replay);
    }
    if (changingTriggers.has(connectionId)) return issue(reply, 409, "connector_trigger_change_in_progress");
    changingTriggers.add(connectionId);
    try {
      if (creation) connectorTriggers.reserveCreation(principal, creation);
      const remoteId = await connector.transport.createTrigger(account, trigger, triggerConfig, destinationAvailable);
      if (!destinationAvailable()) return issue(reply, 409, "connector_trigger_unavailable");
      const previous = connectorTriggers.forRemoteId(remoteId);
      const rule = connectorTriggers.save(spec, principal, remoteId, { request: creation, upsertHash });
      if (!rule) return issue(reply, 409, "connector_trigger_conflict");
      if (previous) reboundAt.set(rule.id, ++bindingRevision);
      return reply.code(201).send(rule);
    } catch {
      return issue(reply, 502, "connector_trigger_unavailable");
    } finally {
      changingTriggers.delete(connectionId);
    }
  }
  app.post("/v1/connector-triggers", create);

  app.delete<{ Params: { id: string } }>("/v1/connector-triggers/:id", async (request, reply) => {
    if (!allowed(request)) return issue(reply, 403, "scope_required");
    const rule = owned(request.params.id, request);
    if (!rule) return issue(reply, 404, "connector_trigger_not_found");
    if (changingTriggers.has(rule.connectionId)) return issue(reply, 409, "connector_trigger_change_in_progress");
    if (rule.remoteDisable === "confirmed") return reply.code(204).send();
    connectorTriggers.disable(rule.id);
    changingTriggers.add(rule.connectionId);
    try {
      await connector.transport.disableTrigger(rule.remoteId);
      connectorTriggers.confirmRemoteDisable(rule.id);
      return reply.code(204).send();
    } catch {
      return issue(reply, 502, "connector_trigger_disabled_locally");
    } finally {
      changingTriggers.delete(rule.connectionId);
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
      // A provider may reuse a remote trigger ID after its local destination changes.
      const receivedRevision = bindingRevision;
      const body = Buffer.from(request.body);
      let event: VerifiedTriggerEvent | undefined;
      try {
        event = await withWebhookVerification(reply.raw, stopping, (signal) =>
          connector.transport.verifyEvent(body, request.headers, secret, signal));
      } catch (error) {
        if (error instanceof WebhookVerificationAborted) {
          return issue(reply, 503, stopping.aborted ? "server_shutting_down" : "connector_verifier_unavailable");
        }
        return issue(reply, 401, "invalid_signature");
      }
      if (reply.raw.destroyed) return reply;
      if (stopping.aborted) return issue(reply, 503, "server_shutting_down");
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
      const acceptNew = (reboundAt.get(rule.id) ?? 0) <= receivedRevision;
      const result = store.fireConnectorEvent(rule.id, event, eventId, payloadDigest(request.body), acceptNew);
      if (result === "unavailable") return reply.code(204).send();
      if (result === "conflict") return issue(reply, 409, "webhook_event_conflict");
      if (result === "invalid_input") return issue(reply, 422, "invalid_webhook_input");
      wake();
      return reply.code(result.duplicate ? 200 : 202).send(result);
    });
  });
  return create;
}
