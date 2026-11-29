import { usageServices, type ModelUsageLimit, type ModelUsageScope } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

type Limits = Omit<ModelUsageLimit, "scope"> & { automatedOnly?: boolean };
export interface ModelCaps {
  server?: readonly Limits[];
  bots?: Readonly<Record<string, readonly Limits[]>>;
}

export function modelCapsPlugin(caps: ModelCaps): HyperbotPlugin {
  return {
    id: "agent-model-caps",
    version: "1",
    provides: [usageServices.policy],
    activate(host) {
      const server = normalize(caps.server, "server");
      const bots = new Map(Object.entries(caps.bots ?? {}).map(([id, settings]) => [id, normalize(settings, "bot")]));
      host.provide(usageServices.policy, {
        id: "agent-model-caps",
        version: "1",
        limits({ botId, automated }: Readonly<ModelUsageScope>) {
          return [...server, ...(bots.get(botId) ?? [])].filter((limit) => !limit.automatedOnly || automated);
        },
      });
    },
  };
}

function normalize(limits: readonly Limits[] = [], scope: ModelUsageLimit["scope"]) {
  if (!Array.isArray(limits) || limits.length > 8 || limits.some(({ period, calls, tokens, automatedOnly }) =>
    !["attempt", "day", "month"].includes(period) || (calls === undefined && tokens === undefined)
    || [calls, tokens].some((limit) => limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
    || (automatedOnly !== undefined && typeof automatedOnly !== "boolean"))) {
    throw new Error("Model caps require a period and non-negative call or token limits");
  }
  return limits.map((limit) => ({ ...limit, scope }));
}
