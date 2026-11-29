import type { UsageDimension, UsageQuery } from "@hyperbot/contracts";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { FastifyInstance } from "fastify";
import { issue, validExpectedAttempt } from "./http.js";

const dayMs = 86_400_000;
const dimensions = new Set<UsageDimension>(["bot", "model", "purpose", "day"]);

function utcDay(value: string): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
}

export function registerUsageApi(app: FastifyInstance, store: RuntimeStore): void {
  app.get<{ Querystring: UsageQuery }>("/v1/usage", async ({ principal, query }, reply) => {
    if (!principal.scopes.includes("bots") && !principal.scopes.includes("groups")) return issue(reply, 403, "scope_required");
    const { botId, groupBy } = query;
    const today = new Date();
    const from = query.from === undefined ? Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1) : utcDay(query.from);
    const to = (query.to === undefined ? Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) : utcDay(query.to)) + dayMs;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 366 * dayMs
      || (groupBy !== undefined && !dimensions.has(groupBy)) || (botId !== undefined && (typeof botId !== "string" || !/^[\w-]{1,64}$/.test(botId)))) {
      return issue(reply, 400, "invalid_usage_query");
    }
    return store.usageForOwner(principal, from, to, botId, groupBy);
  });

  app.get<{ Params: { id: string }; Querystring: { attempt?: string } }>("/v1/runs/:id/usage", async ({ params, principal, query }, reply) => {
    const attempt = query.attempt === undefined ? undefined : /^\d+$/.test(query.attempt) ? Number(query.attempt) : NaN;
    if (!validExpectedAttempt(attempt)) return issue(reply, 400, "invalid_run_attempt");
    return store.usageForRun(params.id, principal, attempt) ?? issue(reply, 404, "run_not_found");
  });
}
