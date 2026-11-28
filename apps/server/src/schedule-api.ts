import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ScheduleCadence } from "@hyperbot/contracts";
import { field, issue, requestKey, value } from "./http.js";
import { nextScheduledAt, validWallClock, type ScheduleSource } from "./schedules.js";
import type { Store } from "./store.js";
import { featureUnavailable } from "./features.js";

function isCadence(input: unknown): input is ScheduleCadence {
  return input === "once" || input === "daily" || input === "weekly" || input === "weekdays";
}

export function registerScheduleApi(app: FastifyInstance, store: Store, wake: () => void, clock: () => number,
                                    interval = 1_000, source: ScheduleSource = store.schedules) {
  const { schedules } = store;
  let timer: ReturnType<typeof setInterval> | undefined;
  app.addHook("onReady", async () => {
    const activeSince = clock();
    function tick() {
      try {
        const now = clock();
        for (const due of source.due(now)) {
          if (store.processScheduledRun(due.id, now, activeSince)?.runId) wake();
        }
      } catch (error) {
        app.log.error({ kind: error instanceof Error ? error.name : "UnknownError" }, "Schedule tick failed");
      }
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

  app.get("/v1/schedules", async ({ principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    return schedules.list(principal.userId, principal.scopes.includes("groups"));
  });
  app.post("/v1/schedules", async ({ body, principal }, reply) => {
    if (!principal.scopes.includes("bots")) return issue(reply, 403, "scope_required");
    const name = field(body, "name", 100);
    const botId = field(body, "botId", 64);
    const instruction = field(body, "instruction", 8_000);
    const startAtLocal = field(body, "startAtLocal", 16);
    const timeZone = field(body, "timeZone", 64);
    const cadence = value(body, "cadence");
    const groupId = field(body, "groupId", 64);
    const handoffBotId = field(body, "handoffBotId", 64);
    if (!name || !botId || !instruction || !startAtLocal || !timeZone || !isCadence(cadence)
      || !validWallClock(startAtLocal, timeZone) || (value(body, "groupId") !== undefined && !groupId)
      || (value(body, "handoffBotId") !== undefined && (!handoffBotId || !groupId || handoffBotId === botId))) {
      return issue(reply, 400, "invalid_schedule");
    }
    const disabled = store.features.destination(groupId, handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (!store.canConfigureAutomation(principal, botId, groupId ?? null, handoffBotId ?? null)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    const spec = { name, botId, instruction, startAtLocal, timeZone, cadence, groupId, handoffBotId };
    const next = nextScheduledAt(spec, clock());
    if (next === null) return issue(reply, 400, "schedule_must_be_in_future");
    return reply.code(201).send(schedules.create(spec, principal, next));
  });
  app.put<{ Params: { id: string } }>("/v1/schedules/:id/state", async (request, reply) => {
    const { id } = request.params;
    const rule = owned(id, request);
    if (!rule) return issue(reply, 404, "schedule_not_found");
    const enabled = value(request.body, "enabled");
    if (typeof enabled !== "boolean") return issue(reply, 400, "invalid_schedule_state");
    const disabled = enabled && store.features.destination(rule.groupId, rule.handoffBotId);
    if (disabled) return featureUnavailable(reply, disabled);
    if (enabled && !store.canConfigureAutomation(rule, rule.botId, rule.groupId, rule.handoffBotId)) {
      return issue(reply, 404, "automation_destination_unavailable");
    }
    return store.setScheduleEnabled(id, enabled, clock());
  });
  app.get<{ Params: { id: string } }>("/v1/schedules/:id/history", async (request, reply) => {
    const { id } = request.params;
    if (!owned(id, request)) return issue(reply, 404, "schedule_not_found");
    return schedules.history(id);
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
}
