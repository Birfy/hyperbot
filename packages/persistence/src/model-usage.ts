import { isDeepStrictEqual } from "node:util";
import type { UsageCounts, UsageDimension, UsageReport } from "@hyperbot/contracts";
import type { ModelUsageLimit, ModelUsagePolicy, ModelUsageScope } from "@hyperbot/core";
import { AgentStateConflict } from "./agent-state.js";
import type { Sqlite } from "./database.js";

const counters = `
  COUNT(CASE WHEN denied = 0 THEN 1 END) AS calls,
  COUNT(CASE WHEN json_extract(usage, '$.status') = 'known' THEN 1 END) AS measuredCalls,
  COUNT(CASE WHEN json_extract(usage, '$.status') = 'unknown' THEN 1 END) AS unknownCalls,
  COUNT(CASE WHEN denied = 0 AND usage IS NULL THEN 1 END) AS unreportedCalls,
  COUNT(CASE WHEN denied = 1 THEN 1 END) AS deniedCalls,
  COALESCE(SUM(json_extract(usage, '$.input_tokens')), 0) AS inputTokens,
  COALESCE(SUM(json_extract(usage, '$.output_tokens')), 0) AS outputTokens`;
const dimensions = {
  bot: "runs.bot_id",
  model: "c.model_id",
  purpose: "c.purpose",
  day: "date(c.started_at / 1000, 'unixepoch')",
} satisfies Record<UsageDimension, string>;
const positive = (value: number | undefined) => value === undefined || (Number.isSafeInteger(value) && value >= 0);

function validModelUsageLimit(limit: ModelUsageLimit): boolean {
  return !!limit && ["server", "bot"].includes(limit.scope) && ["attempt", "day", "month"].includes(limit.period)
    && (limit.calls !== undefined || limit.tokens !== undefined) && positive(limit.calls) && positive(limit.tokens);
}

export class ModelUsageStore {
  constructor(private db: Sqlite, private policy?: ModelUsagePolicy) {}

  admit(scope: ModelUsageScope, executionId: string, callId: string, now = Date.now(), auxiliary = false, hostAttemptLimit?: number): boolean {
    const identity = [scope.runId, executionId, callId] as const;
    const prior = this.db.get<{ denied: number }>(
      "SELECT denied FROM agent_model_calls WHERE run_id = ? AND execution_id = ? AND call_id = ?", ...identity);
    if (prior) return prior.denied === 0;
    // Preserve the Agent Core safety bound for one execution.
    const calls = this.db.get<{ count: number }>(`SELECT count(*) AS count FROM agent_model_calls
      WHERE run_id = ? AND execution_id = ? AND purpose = ? AND denied = 0`, scope.runId, executionId, scope.purpose)!.count;
    const limits = this.policy?.limits(Object.freeze({ ...scope })) ?? [];
    if (!Array.isArray(limits) || limits.length > 24 || limits.some((limit) => !validModelUsageLimit(limit))) {
      throw new Error("Model usage policy returned invalid limits");
    }
    const configuredLimitReached = hostAttemptLimit !== undefined && this.exceeded(scope,
      { scope: "bot", period: "attempt", calls: hostAttemptLimit }, now, auxiliary);
    const denied = calls >= (auxiliary ? 11 : 12) || configuredLimitReached || limits.some((limit) => this.exceeded(scope, limit, now, auxiliary));
    if (auxiliary && denied) return false;
    this.db.prepare(`INSERT INTO agent_model_calls
      (run_id, execution_id, call_id, attempt, purpose, model_id, started_at, denied)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...identity, scope.attempt, auxiliary ? "reply_opening" : scope.purpose, scope.modelId, now, Number(denied));
    return !denied;
  }

  private exceeded(scope: ModelUsageScope, limit: ModelUsageLimit, now: number, auxiliary: boolean): boolean {
    if (auxiliary && limit.tokens !== undefined) return true;
    let counts: UsageCounts;
    if (limit.period === "attempt") {
      counts = this.db.get<UsageCounts>(`SELECT ${counters} FROM agent_model_calls WHERE run_id = ? AND attempt = ?`,
        scope.runId, scope.attempt)!;
    } else {
      const time = new Date(now);
      const start = Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), limit.period === "day" ? time.getUTCDate() : 1);
      counts = this.db.get<UsageCounts>(`SELECT ${counters} FROM agent_model_calls c JOIN runs r ON r.id = c.run_id
        WHERE c.started_at >= ? AND (? IS NULL OR r.bot_id = ?)`,
        start, limit.scope === "bot" ? scope.botId : null, scope.botId)!;
    }
    return (limit.calls !== undefined && counts.calls + Number(auxiliary) >= limit.calls)
      || (limit.tokens !== undefined && counts.inputTokens + counts.outputTokens >= limit.tokens);
  }

  report(runId: string, executionId: string, callId: string, usage: Record<string, unknown>): null {
    const identity = [runId, executionId, callId] as const;
    const prior = this.db.get<{ usage: string | null }>(`SELECT usage FROM agent_model_calls
      WHERE run_id = ? AND execution_id = ? AND call_id = ? AND denied = 0`, ...identity);
    if (!prior || (prior.usage !== null && !isDeepStrictEqual(JSON.parse(prior.usage), usage))) throw new AgentStateConflict();
    if (prior.usage === null) this.db.prepare(`UPDATE agent_model_calls SET usage = ?
      WHERE run_id = ? AND execution_id = ? AND call_id = ?`).run(JSON.stringify(usage), ...identity);
    if (prior.usage === null) this.db.prepare(`INSERT OR IGNORE INTO step_timing
      SELECT run_id, 'model', execution_id || '/' || call_id, started_at, ? FROM agent_model_calls
      WHERE run_id = ? AND execution_id = ? AND call_id = ?`).run(Date.now(), ...identity);
    return null;
  }

  denied(runId: string, executionId: string): boolean {
    return !!this.db.get(`SELECT 1 FROM agent_model_calls WHERE run_id = ? AND execution_id = ? AND purpose = 'agent' AND denied = 1`,
      runId, executionId);
  }

  forRun(runId: string, attempt?: number): UsageReport {
    const sql = `FROM agent_model_calls c LEFT JOIN subagent_tasks s ON s.child_id = c.run_id AND s.root_id = ?
      WHERE (c.run_id = ? OR s.child_id IS NOT NULL) AND (? IS NULL OR COALESCE(s.attempt, c.attempt) = ?)`;
    return this.summarize(sql, [runId, runId, attempt ?? null, attempt ?? null], "purpose");
  }

  forOwner(userId: string, appId: string | null, from: number, to: number, botId: string | undefined,
           groupBy: UsageDimension | undefined, visibility: { where: string; bindings: (string | number | null)[] }): UsageReport {
    const sql = `FROM agent_model_calls c JOIN runs ON runs.id = c.run_id
      WHERE runs.owner_id = ? AND runs.application_id IS ? AND c.started_at >= ? AND c.started_at < ?
      AND (? IS NULL OR runs.bot_id = ?) AND ${visibility.where}`;
    return this.summarize(sql, [userId, appId, from, to, botId ?? null, botId ?? null, ...visibility.bindings], groupBy);
  }

  private summarize(sql: string, params: (string | number | null)[], groupBy?: UsageDimension): UsageReport {
    const totals = this.db.get<UsageCounts>(`SELECT ${counters} ${sql}`, ...params)!;
    const buckets = groupBy ? this.db.all<UsageReport["buckets"][number]>(`SELECT ${dimensions[groupBy]} AS key, ${counters}
      ${sql} GROUP BY key ORDER BY key`, ...params) : [];
    return { totals, buckets };
  }
}
