import { timingSafeEqual } from "node:crypto";
import { STATUS_CODES } from "node:http";
import Fastify, { LogController, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { nativeIdentity, type Principal } from "@hyperbot/persistence/access";
import { registerAdminApi } from "./admin-api.js";
import { registerWorkspaceApi } from "./workspace-api.js";
import { registerBotApi } from "./bot-api.js";
import { attachmentMessageInput, isConversationResourceId, readArtifactIds, registerGroupApi, submitGroupMessage } from "./group-api.js";
import { registerUsageApi } from "./usage-api.js";
import { registerSteeringApi } from "./steering-api.js";
import { registerTaskApi } from "./task-api.js";
import { ContextBuilder } from "@hyperbot/execution/context";
import { AgentStateBridge, agentStateEndpoint } from "@hyperbot/execution/agent-state";
import { AgentStateConflict, InvalidAgentState } from "@hyperbot/persistence/agent-state";
import { registerConnectionApi } from "./connection-api.js";
import { registerConnectorTriggerApi } from "./connector-trigger-api.js";
import { registerComputerApi } from "./computer-api.js";
import { registerMemoryApi } from "./memory-api.js";
import type { ResolveRunHooks, SteeringPolicy } from "@hyperbot/core";
import type { ComputerService } from "@hyperbot/execution/computers";
import type { ConnectorGateway } from "@hyperbot/composio/gateway";
import { sameToolContract } from "@hyperbot/execution/tools";
import { MemoryArtifactStore } from "@hyperbot/persistence/artifacts";
import { serveEvents } from "./events.js";
import type { EventTopic } from "@hyperbot/persistence/event-updates";
import { featureUnavailable, registerUnavailable } from "./features.js";
import { field, issue, requestKey, validExpectedAttempt, value } from "./http.js";
import { isTerminal, type AutomationDestinations, type RunState } from "@hyperbot/contracts";
import type { AgentRuntime, ArtifactStore, ContextCompressor, IdentityProvider, MemoryCapture, MemoryRetriever, MemoryStore, ModelCatalog,
  SchedulePoller, ScheduleRunner, WebhookIngress } from "@hyperbot/core";
import { createMemoryCaptureRunner, createQueue, createRunTools, type MemoryCaptureRunner, type QueueFactory, type RunToolOptions } from "@hyperbot/execution";
import type { BackgroundRunner } from "@hyperbot/runtime";
import { failureStage } from "@hyperbot/persistence/run-diagnostics";
import { Store } from "@hyperbot/persistence/store";

declare module "fastify" {
  interface FastifyContextConfig { agentStateCallback?: boolean }
}

const runStates: readonly RunState[] =
  ["queued", "running", "waiting_user", "waiting_computer", "waiting_child", "succeeded", "failed", "interrupted", "cancelled"];

interface Options extends RunToolOptions {
  queueFactory?: QueueFactory;
  resolveRunHooks?: ResolveRunHooks;
  steeringPolicy?: SteeringPolicy;
  store: Store;
  closeStoreOnClose?: boolean;
  runtime: AgentRuntime;
  compressor: ContextCompressor;
  memories: MemoryStore;
  retriever: MemoryRetriever;
  memoryCapture?: MemoryCapture;
  memoryCaptureRunner?: MemoryCaptureRunner | null;
  token: string;
  clock?: () => number;
  schedulePollMs?: number;
  shutdownDrainMs?: number;
  scheduleSource?: SchedulePoller;
  scheduleRunner?: ScheduleRunner;
  identity?: IdentityProvider;
  webhookIngress?: WebhookIngress;
  maxActiveRuns?: number;
  contextTokenBudget?: number;
  artifacts?: ArtifactStore;
  modelCatalog?: ModelCatalog;
  connector?: ConnectorGateway;
  computers?: ComputerService;
  logger?: FastifyServerOptions["logger"];
}

export function createApi({ store, closeStoreOnClose = true, queueFactory = createQueue, runtime, compressor, memories, retriever,
  memoryCapture, memoryCaptureRunner, resolveRunHooks, steeringPolicy, token, clock = Date.now, schedulePollMs, scheduleSource, scheduleRunner,
  shutdownDrainMs = 5_000,
  maxActiveRuns, contextTokenBudget = 12_000, connector: installedConnector, computers: installedComputers,
  artifacts = new MemoryArtifactStore(), modelCatalog, identity = nativeIdentity, webhookIngress,
  logger = { level: "warn" }, ...toolOptions }: Options) {
  const features = store.features;
  const connector = features.enabled("app-connections") ? installedConnector : undefined;
  const computers = features.enabled("desktop-cua") ? installedComputers : undefined;
  const memoryEnabled = features.enabled("bot-memory");
  const contextEnabled = features.enabled("context-history");
  const { registry: tools, desktopTools, desktopBinding } = createRunTools({ store, memories, artifacts, computers, connector }, toolOptions);
  const app = Fastify({ bodyLimit: 65_536, logger, logController: new LogController({ disableRequestLogging: true }),
    forceCloseConnections: true, return503OnClosing: false });
  const agentState = runtime.usesPersistentAgent ? new AgentStateBridge(store, () => app.server.address(), steeringPolicy) : undefined;
  const captureFactory = memoryCaptureRunner === undefined && memoryCapture
    ? createMemoryCaptureRunner(store, memories, memoryCapture) : memoryCaptureRunner;
  const capture = memoryEnabled ? captureFactory?.({
    report(runId) {
      app.log.warn({ event: "memory.capture_failed", runId }, "Background Bot memory capture failed");
    },
    openBudget: agentState ? (job) => agentState.openBudget({ job }) : undefined,
  }) : undefined;
  let schedules: BackgroundRunner | undefined;
  app.setErrorHandler((error, request, reply) => {
    const status = value(error, "statusCode");
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500) {
      return reply.code(status).send({ statusCode: status, code: value(error, "code"), error: STATUS_CODES[status],
        message: error instanceof Error ? error.message : STATUS_CODES[status] });
    }
    app.log.error({ event: "http.error", route: request.routeOptions.url, status: 500 }, "HTTP request failed");
    return issue(reply, 500, "internal_error");
  });
  store.observeRuns((diagnostic) => {
    if (diagnostic.event === "run.issue") {
      const level = diagnostic.code === "context_compressor_fallback" || diagnostic.code === "memory_retriever_fallback" ? "warn" : "error";
      app.log[level](diagnostic, "Run issue");
    } else if (diagnostic.error) {
      app.log.warn(diagnostic, "Run state or delivery requires attention");
    } else app.log.info(diagnostic, "Run activity");
  });
  const queue = queueFactory(store, runtime, new ContextBuilder(compressor, contextEnabled ? contextTokenBudget : 0),
    memoryEnabled ? memories : undefined, retriever, (_error, runId, code, stage) => {
    if (runId) store.recordRunDiagnostic(runId, { event: "run.issue", code, failureStage: code ? failureStage(code, stage) : stage });
    else app.log.error({ event: "queue.error", code }, "Job queue failed");
  }, tools, artifacts, maxActiveRuns, agentState, desktopTools, resolveRunHooks, agentState ? steeringPolicy : undefined);
  const expected = Buffer.from(`Bearer ${token}`);
  const shutdown = new AbortController();
  let taskTimer: ReturnType<typeof setInterval> | undefined;
  app.decorateRequest("principal");
  function authenticate({ headers }: FastifyRequest) {
    const header = headers.authorization;
    const provided = Buffer.from(header ?? "");
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) return store.access.admin();
    if (!header) return undefined;
    let credential: string | undefined;
    try {
      credential = identity.resolve({ authorization: header, origin: headers.origin });
    } catch {
      return undefined;
    }
    return typeof credential === "string" ? store.access.resolve(credential, headers.origin) : undefined;
  }
  function authorize(request: FastifyRequest): Principal | undefined {
    if (shutdown.signal.aborted) return undefined;
    const principal = authenticate(request);
    return principal === "origin_not_allowed" ? undefined : principal;
  }
  function authenticateRequest(request: FastifyRequest, reply: FastifyReply) {
    if (request.routeOptions.config.agentStateCallback) return;
    if (shutdown.signal.aborted) return issue(reply, 503, "server_shutting_down");
    if (request.routeOptions.config.signedWebhook || request.routeOptions.config.connectorCallback
      || request.routeOptions.config.workspaceInvitationAcceptance) return;
    const principal = authenticate(request);
    if (principal === "origin_not_allowed") return issue(reply, 403, principal);
    if (!principal) {
      reply.header("WWW-Authenticate", "Bearer");
      return issue(reply, 401, "unauthorized");
    }
    request.principal = principal;
  }
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    return authenticateRequest(request, reply);
  });
  app.addHook("preHandler", async (request, reply) => {
    // Credential or origin policy may have changed while the body was being read.
    if (request.body !== undefined || shutdown.signal.aborted) return authenticateRequest(request, reply);
  });
  app.addHook("onReady", async () => {
    await computers?.initialize().catch(() => app.log.warn("Desktop backend was unavailable during startup"));
    store.interruptStaleRuns(!!agentState, (run, pause, { request: specification, memoryIds }) => {
      if (specification.steeringRevision && !queue.steeringPolicyMatches(run, specification.steeringRevision)) return "steering_unavailable";
      if (!queue.runHooksAvailable(run, specification.runHooks)) return "run_hooks_changed";
      if (!queue.memoryContextAvailable(run, specification.memories, memoryIds)) return "memory_context_unavailable";
      if (!store.inputArtifactContextAvailable(run.id, specification.inputArtifacts?.map(({ id }) => id) ?? [])) {
        return "input_artifact_context_unavailable";
      }
      if (!contextEnabled && (specification.history.length || specification.groupHistory?.length || specification.historySummaries?.length)) return false;
      const scope = store.toolScope(run.id);
      if (!scope) return false;
      const desktopRevision = store.desktopRevision(run.id);
      if (desktopRevision && computers && !computers.compatible(run.id)) return "computer_backend_changed";
      if (desktopRevision ? !computers : store.hasDesktopToolHistory(run.id)) return false;
      const enabled = store.tools.enabled(run.botId);
      const offers = tools.available(scope, enabled);
      const original = new Map(specification.tools?.map((tool) => [tool.name, tool]));
      return store.tools.calls(pause).every((call) => call.status !== "pending" && call.status !== "ready"
        || offers.some(({ definition, binding }) => sameToolContract(original.get(call.name), definition) && definition.version === call.version
          && (call.effect === null || definition.effect === call.effect) && (binding ?? null) === call.binding)
        || (desktopRevision && computers && !computers.available && desktopTools?.available(call.name, scope)
          && enabled.has(call.name) && call.binding === desktopBinding && desktopTools.definitions().some((definition) =>
            sameToolContract(original.get(call.name), definition) && definition.version === call.version
            && (call.effect === null || definition.effect === call.effect))));
    });
    if (features.enabled("schedules")) {
      const factory = scheduleRunner ?? (await import("@hyperbot/automation")).createScheduleRunner(scheduleSource ?? store.schedules,
        (id, now, activeSince) => !!store.processScheduledRun(id, now, activeSince)?.runId);
      schedules = factory({ clock, interval: schedulePollMs, wake: () => queue.wake(),
        report(error) { app.log.error({ kind: error instanceof Error ? error.name : "UnknownError" }, "Schedule tick failed"); },
      });
    }
    computers?.startMaintenance();
    queue.wake();
    taskTimer = setInterval(() => queue.wake(), 5000).unref();
  });
  app.addHook("preClose", async () => {
    shutdown.abort();
    clearInterval(taskTimer);
    const results = await Promise.allSettled([
      Promise.resolve().then(() => schedules?.stop()),
      Promise.resolve().then(() => capture?.stop()),
      Promise.resolve().then(() => queue.stop(shutdownDrainMs)),
      Promise.resolve().then(() => computers?.stopMaintenance()),
    ]);
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Hyperbot background shutdown failed");
  });
  app.addHook("onListen", async () => {
    capture?.start();
    schedules?.start();
    if (agentState) queue.wake();
  });
  if (closeStoreOnClose) app.addHook("onClose", async () => { store.close(); });

  registerAdminApi(app, store, (id, pause) => queue.cancel(id, pause));
  registerWorkspaceApi(app, store, (id, pause) => queue.cancel(id, pause));
  if (features.enabled("group-chat")) registerGroupApi(app, store, () => queue.wake(), authorize, (id, pause) => queue.cancel(id, pause));
  else registerUnavailable(app, "group-chat", "/v1/groups");
  registerTaskApi(app, store, tools, artifacts, () => queue.wake(), authorize, (id, pause) => queue.cancel(id, pause));
  if (agentState) registerUsageApi(app, store);
  if (steeringPolicy && agentState) registerSteeringApi(app, store, (run) => queue.canSteer(run));
  registerComputerApi(app, store, computers, () => queue.wake());
  if (memoryEnabled) registerMemoryApi(app, store, memories, !!capture);
  else registerUnavailable(app, "bot-memory", "/v1/bots/:id/memories");
  if (agentState) app.post(agentStateEndpoint, { config: { agentStateCallback: true }, bodyLimit: 1_600_000 }, async (request, reply) => {
    if (!request.ip || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip)) return issue(reply, 404, "not_found");
    try {
      const result = agentState.apply(request.headers.authorization, request.body);
      if (result === undefined) return issue(reply, 401, "invalid_execution_grant");
      return { value: result };
    } catch (error) {
      if (error instanceof InvalidAgentState) return issue(reply, 400, "invalid_agent_state");
      if (error instanceof AgentStateConflict) return issue(reply, 409, "agent_state_conflict");
      throw error;
    }
  });
  if (connector) {
    registerConnectionApi(app, store, connector, (id, pause) => queue.cancel(id, pause));
  } else {
    registerUnavailable(app, "app-connections", "/v1/connectors", "/v1/connections");
    app.get("/v1/connections/callback", { config: { connectorCallback: true } }, async (_request, reply) => featureUnavailable(reply, "app-connections"));
  }
  const connectorTriggersEnabled = !!connector?.webhookSecret && features.enabled("connector-triggers");
  const createConnectorTrigger = connector && connectorTriggersEnabled
    ? registerConnectorTriggerApi(app, store, connector, () => queue.wake(), shutdown.signal) : undefined;
  if (!createConnectorTrigger) {
    registerUnavailable(app, "connector-triggers", "/v1/connector-triggers");
    app.post("/v1/hooks/composio", { config: { signedWebhook: true } }, async (_request, reply) => featureUnavailable(reply, "connector-triggers"));
  }
  let webhookBearer = false;
  app.register(async (automations) => {
    const createSchedule = features.enabled("schedules")
      ? (await import("./schedule-api.js")).registerScheduleApi(automations, store, () => queue.wake(), clock) : undefined;
    if (!createSchedule) registerUnavailable(automations, "schedules", "/v1/schedules");
    const verifier = features.enabled("webhooks")
      ? webhookIngress ?? (await import("@hyperbot/automation")).nativeWebhookIngress : undefined;
    webhookBearer = typeof verifier?.verifyBearer === "function";
    const createWebhook = verifier
      ? (await import("./webhook-api.js")).registerWebhookApi(automations, store, () => queue.wake(), verifier, shutdown.signal) : undefined;
    if (!createWebhook) {
      registerUnavailable(automations, "webhooks", "/v1/webhooks");
      automations.post("/v1/hooks/:id", { config: { signedWebhook: true } }, async (_request, reply) => featureUnavailable(reply, "webhooks"));
    }
    const automationCreators = {
      schedule: { create: createSchedule, feature: "schedules" },
      webhook: { create: createWebhook, feature: "webhooks" },
      composio: { create: createConnectorTrigger, feature: "connector-triggers" },
    } as const;
    automations.post("/v1/automations", async ({ body, principal, headers }, reply) => {
      if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
      const source = value(body, "source");
      if (source !== "schedule" && source !== "webhook" && source !== "composio") return issue(reply, 400, "invalid_automation_source");
      const { create, feature } = automationCreators[source];
      return create ? create({ body: value(body, "spec"), principal, headers }, reply) : featureUnavailable(reply, feature);
    });
  });
  app.get<{ Params: { id: string } }>("/v1/bots/:id/automation-destinations", async ({ params: { id }, principal }, reply) => {
    if (!principal.scopes.includes("bots") || !store.ownsBot(id, principal.userId)) return issue(reply, 404, "bot_not_found");
    const conversations = store.listConversations(id, principal.userId, principal.appId);
    const previews = store.conversations.privatePreviews(conversations.map(({ id }) => id), principal.userId, principal.appId);
    const groups: AutomationDestinations["groups"] = [];
    if (principal.scopes.includes("groups") && features.enabled("group-chat")) {
      for (const group of store.groups.list(principal.userId)) {
        if (!store.canConfigureAutomation(principal, id, { groupId: group.id })) continue;
        const handoffBots = features.enabled("bot-handoff") ? store.groups.members(group.id).filter(({ kind, id: memberId }) =>
          kind === "bot" && memberId !== id && store.canConfigureAutomation(principal, id, { groupId: group.id, handoffBotId: memberId })) : [];
        groups.push({ ...group, handoffBots });
      }
    }
    return { conversations: conversations.map((conversation) => ({ ...conversation, preview: previews.get(conversation.id) ?? null })), groups };
  });
  app.get("/v1/health", async ({ principal }, reply) =>
    principal.appId === null ? queue.health() : issue(reply, 403, "owner_required"));
  app.get("/v1/capabilities", async ({ principal }) => ({
    ...(principal.scopes.includes("bots") ? { botTools: tools.definitions().map(({ name }) => name) } : {}),
    apiVersion: 1, execution: "openjiuwen", features: [
      "run-events", "run-cancel", "actions", "artifacts", "workspaces",
      ...(agentState && (principal.scopes.includes("bots") || principal.scopes.includes("groups")) ? ["model-usage"] : []),
      ...(agentState && steeringPolicy && store.access.isHuman(principal.userId)
        && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat"))) ? ["run-steering"] : []),
      ...(principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")) ? ["run-event-feed"] : []),
      ...(store.access.isHuman(principal.userId) ? ["action-inbox-events"] : []),
      ...(principal.scopes.includes("bots") || principal.scopes.includes("groups") ? ["artifact-shares", "artifact-preview"] : []),
      ...(store.access.isHuman(principal.userId)
        && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")))
        ? ["artifact-uploads"] : []),
      ...(capture && principal.scopes.includes("bots") ? ["bot-memory-capture"] : []),
      ...(principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat"))
        ? ["conversation-messages", "conversation-run-events", "message-quotes"] : []),
      ...(principal.scopes.includes("groups") && features.enabled("group-chat") ? ["group-run-context"] : []),
      ...(principal.scopes.includes("bots") || principal.scopes.includes("groups") ? ["run-list", "run-context"] : []),
      ...(principal.scopes.includes("bots") ? ["direct-runs", "bot-creation-idempotency", "private-conversations", "conversation-run-snapshot", "bot-shares", "run-input-artifacts",
        ...(["bot-memory", "webhooks", "schedules", "local-tools"] as const).filter((feature) => features.enabled(feature))] : []),
      ...(principal.scopes.includes("bots") && webhookBearer ? ["webhook-bearer"] : []),
      ...(principal.scopes.includes("bots") && features.enabled("webhooks")
        ? ["webhook-creation-idempotency", "webhook-rotation-idempotency"] : []),
      ...(principal.scopes.includes("bots") && features.enabled("schedules") ? ["schedule-creation-idempotency"] : []),
      ...(principal.scopes.includes("bots") && principal.scopes.includes("connections") && connectorTriggersEnabled
        ? ["connector-trigger-creation-idempotency"] : []),
      ...(principal.scopes.includes("bots") && (features.enabled("schedules") || features.enabled("webhooks")
        || (connectorTriggersEnabled && principal.scopes.includes("connections"))) ? ["automation-create", "automation-destination-options", "automation-private-destination", "automation-run-retry"] : []),
      ...(contextEnabled && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")))
        ? ["context-history"] : []),
      ...(agentState && (principal.scopes.includes("bots") || (principal.scopes.includes("groups") && features.enabled("group-chat")))
        ? ["persistent-agent"] : []),
      ...(principal.scopes.includes("groups") && features.enabled("group-chat")
        ? ["group-chat", "group-artifacts", "result-delivery", ...(features.enabled("bot-handoff") ? ["bot-handoff", "handoff-retry"] : [])] : []),
      ...(principal.scopes.includes("computers") ? ["bot-computer", ...(computers ? ["desktop-cua"] : [])] : []),
      ...(principal.scopes.includes("computers") && computers?.canUseBrowser ? ["desktop-browser"] : []),
      ...(principal.scopes.includes("computers") && computers?.canExportFiles ? ["desktop-artifact-export"] : []),
      ...(principal.scopes.includes("computers") && computers?.canStageArtifacts ? ["desktop-artifact-input"] : []),
      ...(connector && principal.scopes.includes("connections") ? ["app-connections"] : []),
      ...(connectorTriggersEnabled && principal.scopes.includes("connections") && principal.scopes.includes("bots")
        ? ["connector-triggers"] : []),
    ],
  }));
  app.get("/v1/me", async ({ principal }) => store.access.getUser(principal.userId)!);
  registerBotApi(app, store, tools, (id, pause) => queue.cancel(id, pause), modelCatalog);
  function usableConversation(id: string, principal?: Principal) {
    if (!principal?.scopes.includes("bots")) return undefined;
    const conversation = store.getConversation(id, principal.userId, principal.appId);
    return conversation && store.canUseBot(conversation.botId, principal) ? conversation : undefined;
  }
  function readableConversation(id: string, principal?: Principal) {
    if (!principal) return undefined;
    const conversation = store.conversations.get(id);
    if (!conversation || conversation.workspaceId !== store.access.workspaceOf(principal.userId)) return undefined;
    if (conversation.kind === "private") return usableConversation(id, principal) ? conversation : undefined;
    return features.enabled("group-chat") && principal.scopes.includes("groups") && store.groups.hasMember(id, "user", principal.userId)
      ? conversation : undefined;
  }
  app.post("/v1/conversations", async (request, reply) => {
    const { principal } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const botId = field(request.body, "botId", 64);
    if (!botId || !store.canUseBot(botId, principal)) return issue(reply, 404, "bot_not_found");
    const applicationId = store.ownsBot(botId, principal.userId) ? null : principal.appId;
    const key = request.headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const reuseExisting = value(request.body, "reuseExisting");
    if (reuseExisting !== undefined && typeof reuseExisting !== "boolean") return issue(reply, 400, "invalid_request");
    return reply.code(201).send(store.createConversation(botId, principal.userId, applicationId, key, reuseExisting));
  });
  app.get<{ Querystring: { botId?: unknown; includePreview?: string } }>("/v1/conversations", async (request, reply) => {
    const { principal, query } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    if (typeof query.botId !== "string" || !store.canUseBot(query.botId, principal)) return issue(reply, 404, "bot_not_found");
    const conversations = store.listConversations(query.botId, principal.userId, principal.appId);
    if (query.includePreview !== "1") return conversations;
    const previews = store.conversations.privatePreviews(conversations.map(({ id }) => id), principal.userId, principal.appId);
    return conversations.map((conversation) => ({ ...conversation, preview: previews.get(conversation.id) ?? null }));
  });
  app.get<{ Params: { id: string }; Querystring: { includeEventCursor?: string } }>("/v1/conversations/:id/runs", async (request, reply) => {
    if (!request.principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const { id } = request.params;
    if (!usableConversation(id, request.principal)) return issue(reply, 404, "conversation_not_found");
    return request.query.includeEventCursor === "1" ? store.conversationRunSnapshot(id) : store.listRuns(id);
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id", async ({ params, principal }, reply) =>
    readableConversation(params.id, principal) ?? issue(reply, 404, "conversation_not_found"));
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/members", async ({ params, principal }, reply) =>
    readableConversation(params.id, principal) ? store.conversations.members(params.id) : issue(reply, 404, "conversation_not_found"));
  app.get<{ Params: { id: string }; Querystring: { before?: unknown } }>("/v1/conversations/:id/chat", async ({ params, principal, query }, reply) => {
    if (!readableConversation(params.id, principal)) return issue(reply, 404, "conversation_not_found");
    if (query.before !== undefined && !isConversationResourceId(query.before)) return issue(reply, 400, "invalid_message_cursor");
    return store.conversationChatPage(params.id, query.before) ?? issue(reply, 400, "invalid_message_cursor");
  });
  app.get<{ Params: { id: string }; Querystring: { after?: unknown } }>("/v1/conversations/:id/messages", async ({ params, principal, query }, reply) => {
    if (!readableConversation(params.id, principal)) return issue(reply, 404, "conversation_not_found");
    if (query.after !== undefined && !isConversationResourceId(query.after)) return issue(reply, 400, "invalid_message_cursor");
    return store.conversations.messages(params.id, query.after) ?? issue(reply, 400, "invalid_message_cursor");
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/messages/events", async (request, reply) => {
    const { id } = request.params;
    if (!readableConversation(id, request.principal)) return issue(reply, 404, "conversation_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `messages:${id}` },
      () => !!readableConversation(id, authorize(request)), (cursor) => ({ events: store.conversations.eventsAfter(id, cursor) }));
  });
  app.get<{ Params: { id: string } }>("/v1/conversations/:id/events", async (request, reply) => {
    const { id } = request.params;
    const canRead = (principal?: Principal) => readableConversation(id, principal);
    if (!canRead(request.principal)) return issue(reply, 404, "conversation_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `conversation:${id}` },
      () => !!canRead(authorize(request)), (cursor) => ({ events: store.conversationEventsAfter(id, cursor) }));
  });

  function submit(reply: FastifyReply, botId: string, conversationId: string | null, input: unknown, key: unknown, principal: Principal,
                  dispatch = false, artifactIds: string[] = [], replyToMessageId?: string) {
    if (!requestKey(key) || typeof input !== "string") {
      return issue(reply, 400, "invalid_run_or_idempotency_key");
    }
    const accepted = store.enqueue(botId, conversationId, input, key, principal, { messageScoped: dispatch, artifactIds, replyToMessageId });
    if (typeof accepted === "string") return issue(reply, 404, accepted);
    if (!accepted) return issue(reply, 409, "idempotency_conflict");
    queue.wake();
    if (dispatch && conversationId) {
      const message = store.messageForRun(conversationId, accepted.run.id);
      if (!message) throw new Error("Conversation run has no source message");
      return reply.code(accepted.created ? 201 : 200).send({ message, runs: [accepted.run] });
    }
    return reply.code(accepted.created ? 202 : 200).send(accepted.run);
  }

  app.post("/v1/runs", async (request, reply) => {
    const { principal } = request;
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const botId = field(request.body, "botId", 64);
    if (!botId || !store.canUseBot(botId, principal)) return issue(reply, 404, "bot_not_found");
    const conversationId = field(request.body, "conversationId", 64);
    if (value(request.body, "conversationId") !== undefined) {
      if (!conversationId) return issue(reply, 400, "invalid_conversation_id");
      const conversation = usableConversation(conversationId, principal);
      if (!conversation || conversation.botId !== botId) return issue(reply, 404, "conversation_not_found");
    }
    const files = readArtifactIds(value(request.body, "artifactIds"));
    if (!files) return issue(reply, 400, "invalid_artifact_references");
    return submit(reply, botId, conversationId ?? null, attachmentMessageInput(request.body, files),
      request.headers["idempotency-key"], principal, false, files);
  });
  app.post<{ Params: { id: string }; Querystring: { format?: unknown } }>("/v1/conversations/:id/messages", async (request, reply) => {
    const { principal, params, query } = request;
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    if (query.format !== undefined && query.format !== "dispatch") return issue(reply, 400, "invalid_message_format");
    const conversation = readableConversation(params.id, principal);
    if (!conversation) return issue(reply, 404, "conversation_not_found");
    if (conversation.kind === "group") return query.format === "dispatch"
      ? submitGroupMessage(store, () => queue.wake(), conversation.id, request, reply, true)
      : issue(reply, 404, "conversation_not_found");
    const canonical = query.format === "dispatch";
    const files = canonical ? readArtifactIds(value(request.body, "artifactIds")) : [];
    if (!files) return issue(reply, 400, "invalid_artifact_references");
    const quote = value(request.body, "replyToMessageId");
    if (quote !== undefined && !isConversationResourceId(quote)) return issue(reply, 400, "invalid_message_reference");
    if (canonical) {
      const mentions = value(request.body, "mentionedBotIds");
      if (mentions !== undefined && (!Array.isArray(mentions) || mentions.length)) return issue(reply, 400, "invalid_mentions");
      if (value(request.body, "handoffBotId") !== undefined) return issue(reply, 400, "invalid_handoff");
    }
    return submit(reply, conversation.botId, conversation.id,
      attachmentMessageInput(request.body, files), request.headers["idempotency-key"], principal, canonical, files, quote);
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id", async (request, reply) => {
    return store.visibleRun(request.params.id, request.principal) ?? issue(reply, 404, "run_not_found");
  });
  app.get<{ Querystring: { before?: unknown; limit?: unknown; state?: unknown; includeEventCursor?: string } }>("/v1/runs", async ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    const { before, state } = query;
    const limit = query.limit === undefined ? 40 : typeof query.limit === "string" && /^\d{1,3}$/.test(query.limit) ? Number(query.limit) : 0;
    if (limit < 1 || limit > 100 || (before !== undefined && (typeof before !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(before)))
      || (state !== undefined && (typeof state !== "string" || !runStates.some((allowed) => allowed === state)))) {
      return issue(reply, 400, "invalid_run_query");
    }
    return store.visibleRuns(principal, { before, limit, state: state as RunState | undefined,
      includeEventCursor: query.includeEventCursor === "1" }) ?? issue(reply, 400, "invalid_run_cursor");
  });
  app.get<{ Params: { id: string } }>("/v1/runs/:id/summary", async ({ params, principal }, reply) => {
    const summary = store.visibleRunSummary(params.id, principal);
    if (!summary) return issue(reply, 404, "run_not_found");
    if (steeringPolicy && agentState && store.canSubmitSteering(params.id, principal) && queue.canSteer(summary.run)) summary.canSteer = true;
    return summary;
  });
  app.get<{ Params: { id: string }; Querystring: { attempt?: unknown } }>("/v1/runs/:id/context", async ({ params, principal, query }, reply) => {
    const run = store.visibleRun(params.id, principal);
    if (!run || !store.canManageRun(params.id, principal.userId)) return issue(reply, 404, "run_not_found");
    const attempt = typeof query.attempt === "string" && /^\d+$/.test(query.attempt) ? Number(query.attempt) : undefined;
    if (query.attempt !== undefined && !Number.isSafeInteger(attempt)) return issue(reply, 400, "invalid_run_attempt");
    return store.runContext(run, attempt) ?? issue(reply, 404, "run_context_not_found");
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/cancel", async ({ params, principal, body }, reply) => {
    const run = store.visibleRun(params.id, principal);
    if (!run || !store.canManageRun(run.id, principal.userId)) return issue(reply, 404, "run_not_found");
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_request");
    const result = store.cancelRun(run, expectedAttempt);
    if (result === "attempt_changed") return issue(reply, 409, "run_attempt_changed");
    for (const stopped of result.stopped) queue.cancel(stopped.runId, stopped.pause);
    return result.run;
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/retry-handoff", async ({ params, principal, headers, body }, reply) => {
    if (!features.enabled("bot-handoff")) {
      const run = store.visibleRun(params.id, principal);
      if (!run || !store.isRunOwner(run.id, principal.userId)) return issue(reply, 404, "run_not_found");
      return featureUnavailable(reply, "bot-handoff");
    }
    const key = headers["idempotency-key"];
    if (!requestKey(key)) return issue(reply, 400, "invalid_run_or_idempotency_key");
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_request");
    const result = store.retryHandoff(params.id, key, principal, expectedAttempt);
    if (!result) return issue(reply, 404, "run_not_found");
    if (result === "unavailable") return issue(reply, 409, "handoff_retry_unavailable");
    queue.wake();
    return reply.code(result.created ? 202 : 200).send(result.run);
  });
  app.post<{ Params: { id: string } }>("/v1/runs/:id/retry-automation", async ({ params, principal, headers, body }, reply) => {
    const key = headers["idempotency-key"];
    if (!requestKey(key)) return issue(reply, 400, "invalid_run_or_idempotency_key");
    const expectedAttempt = value(body, "expectedAttempt");
    if (!validExpectedAttempt(expectedAttempt)) return issue(reply, 400, "invalid_request");
    const result = store.retryAutomation(params.id, key, principal, expectedAttempt);
    if (!result) return issue(reply, 404, "run_not_found");
    if (result === "unavailable") return issue(reply, 409, "automation_retry_unavailable");
    queue.wake();
    return reply.code(result.created ? 202 : 200).send(result.run);
  });
  app.get<{ Querystring: { runId?: unknown; conversationId?: unknown } }>("/v1/events", async (request, reply) => {
    const { runId, conversationId } = request.query;
    if ((runId !== undefined && !isConversationResourceId(runId))
      || (conversationId !== undefined && !isConversationResourceId(conversationId))) {
      return issue(reply, 400, "invalid_event_filter");
    }
    const { principal } = request;
    const maySubscribe = (identity: Principal) => identity.scopes.includes("bots")
      || (identity.scopes.includes("groups") && features.enabled("group-chat"));
    if (!maySubscribe(principal)) return issue(reply, 403, "scope_required");
    if (runId && !store.canReadRunEvent(runId, principal)) return issue(reply, 404, "run_not_found");
    if (conversationId && !readableConversation(conversationId, principal)) return issue(reply, 404, "conversation_not_found");
    let subscriber = principal;
    const topic: EventTopic = runId ? `run:${runId}` : conversationId ? `conversation:${conversationId}` : "runs";
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic }, () => {
      const current = authorize(request);
      if (!current || current.userId !== principal.userId || current.appId !== principal.appId
        || current.credentialId !== principal.credentialId || !maySubscribe(current)) return false;
      if (runId && !store.canReadRunEvent(runId, current)) return false;
      if (conversationId && !readableConversation(conversationId, current)) return false;
      subscriber = current;
      return true;
    }, (cursor) => store.visibleRunEvents(subscriber, { runId, conversationId }, cursor),
    (event) => store.canReadRunEvent(event.runId, subscriber, event.type === "run.delivery_changed"));
  });

  app.get<{ Params: { id: string }; Querystring: { follow?: string } }>("/v1/runs/:id/events", async (request, reply) => {
    const { id } = request.params;
    const follow = request.query.follow === "1";
    if (!store.visibleRun(id, request.principal)) return issue(reply, 404, "run_not_found");
    return serveEvents(reply, request.headers["last-event-id"], { updates: store.eventUpdates, topic: `run:${id}` }, () => {
      const principal = authorize(request);
      return !!principal && !!store.visibleRun(id, principal);
    }, (cursor) => {
      const terminal = isTerminal(store.getRun(id)!.state);
      const { events, more } = store.runEventPage(id, cursor, follow ? authorize(request) : undefined);
      const finiteReplay = terminal && !follow;
      return { events, done: finiteReplay && !more, drain: finiteReplay && more, idlePollMs: terminal ? 1000 : undefined };
    });
  });


  return app;
}
