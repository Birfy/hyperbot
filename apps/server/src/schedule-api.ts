import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ScheduleCadence } from "@hyperbot/contracts";
import type { SchedulePoller } from "@hyperbot/core";
import { field, issue, requestKey, value } from "./http.js";
import { validWallClock } from "./schedules.js";
import type { Store } from "./store.js";
import { featureUnavailable } from "./features.js";
import { parseAutomationDestination } from "./automation-destination.js";
import { withDeadline } from "./async.js";

function isCadence(input: unknown): input is ScheduleCadence {
  return input === "once" || input === "daily" || input === "weekly" || input === "weekdays";
}

export function registerScheduleApi(app: FastifyInstance, store: Store, wake: () => void, clock: () => number,
                                    shutdown: AbortSignal, interval = 1_000, source: SchedulePoller = store.schedules) {
  const { schedules } = store;
  let timer: ReturnType<typeof setInterval> | undefined;
  app.addHook("onReady", async () => {
    const activeSince = clock();
    let polling = false;
    function tick() {
      if (shutdown.aborted || polling) return;
      polling = true;
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(5_000)]);
      const pending = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return source.due(clock(), signal);
      });
      const release = () => { polling = false; };
      // Keep one underlying poll even if an adapter takes longer to acknowledge cancellation.
      void pending.then(release, release);
      void withDeadline(pending, signal).then((candidates) => {
        if (signal.aborted) return;
        if (!Array.isArray(candidates)) throw new Error("Schedule poller must return an array");
        const now = clock();
        const ids = new Set<string>();
        for (const candidate of candidates.slice(0, 1000)) {
          if (typeof candidate?.id !== "string" || !candidate.id || candidate.id.length > 64 || ids.has(candidate.id)) continue;
          ids.add(candidate.id);
          if (store.processScheduledRun(candidate.id, now, activeSince)?.runId) wake();
          if (ids.size === 100) break;
        }
      }).catch((error: unknown) => {
        if (!shutdown.aborted) app.log.error({ kind: error instanceof Error ? error.name : "UnknownError" }, "Schedule tick failed");
      });
    }
    tick();
    timer = setInterval(tick, interval).unref();
  });
  app.addHook("preClose", async () => { clearInterval(timer); });

  function owned(id: string, { principal }: FastifyRequest) {
    const record = schedules.get(id);
    return record?.userId === principal.userId && principal.scopes.includes("bots")
      && (!record.groupId || principal.scopes.includes("groups")) ? record : undefined;
  }

  app.get<{ Querystring: { includeLatest?: string } }>("/v1/schedules", async ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const rules = schedules.list(principal.userId, principal.scopes.includes("groups"));
    return query.includeLatest === "1" ? store.withLatestAutomation("schedule", rules, principal) : rules;
  });
  async function create({ body, principal, headers }: Pick<FastifyRequest, "body" | "principal" | "headers">, reply: FastifyReply) {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const key = headers["idempotency-key"];
    if (key !== undefined && !requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const name = field(body, "name", 100);
    const botId = field(body, "botId", 64);
    const instruction = field(body, "instruction", 8_000);
    const startAtLocal = field(body, "startAtLocal", 16);
    const timeZone = field(body, "timeZone", 64);
    const cadence = value(body, "cadence");
    const target = botId && parseAutomationDestination(body, botId);
    if (!name || !botId || !instruction || !startAtLocal || !timeZone || !isCadence(cadence)
      || !validWallClock(startAtLocal, timeZone) || !target) {
      return issue(reply, 400, "invalid_schedule");
    }
    const disabled = store.features.destination(target.groupId, target.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (!store.canConfigureAutomation(principal, botId, target)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    const spec = { name, botId, instruction, startAtLocal, timeZone, cadence, ...target };
    const accepted = schedules.register(spec, principal, clock(), key);
    if (!accepted) return issue(reply, 400, "schedule_must_be_in_future");
    if (accepted === "conflict") return issue(reply, 409, "idempotency_conflict");
    return reply.code(accepted.created ? 201 : 200).send(accepted.schedule);
  }
  app.post("/v1/schedules", create);
  app.put<{ Params: { id: string } }>("/v1/schedules/:id/state", async (request, reply) => {
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    const enabled = value(request.body, "enabled");
    if (typeof enabled !== "boolean") return issue(reply, 400, "invalid_schedule_state");
    const disabled = enabled && store.features.destination(rule.groupId, rule.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (enabled && !store.canConfigureAutomation(rule, rule.botId, rule)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    return store.setScheduleEnabled(id, enabled, clock());
  });
  app.get<{ Params: { id: string } }>("/v1/schedules/:id/history", async (request, reply) => {
    const { id } = request.params;
    if (!owned(id, request)) return issue(reply, 404, "schedule_not_found");
    return store.scheduleHistory(id, request.principal);
  });
  app.post<{ Params: { id: string } }>("/v1/schedules/:id/run", async (request, reply) => {
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    const key = request.headers["idempotency-key"];
    if (!requestKey(key)) return issue(reply, 400, "invalid_idempotency_key");
    const disabled = store.features.destination(rule.groupId, rule.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    const occurrence = store.runScheduleNow(id, key, clock());
    if (!occurrence) return issue(reply, 404, "automation_destination_unavailable");
    wake();
    return reply.code(202).send(occurrence);
  });
  return create;
}
