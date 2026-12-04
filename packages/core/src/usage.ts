import type { ModelCallPurpose } from "@hyperbot/contracts";
import { pluginService } from "@hyperbot/runtime";

/** Private callback capability bound to a run or memory job by the host. */
export interface ModelBudgetGrant {
  url: string;
  token: string;
  modelConnection?: { baseUrl: string; apiKey: string };
}

export interface ModelUsageScope {
  runId: string;
  attempt: number;
  botId: string;
  userId: string;
  appId: string | null;
  modelId: string | null;
  purpose: ModelCallPurpose;
  automated: boolean;
}

export interface ModelUsageLimit {
  scope: "server" | "bot";
  period: "attempt" | "day" | "month";
  calls?: number;
  tokens?: number;
}

export interface ModelUsagePolicy {
  id: string;
  version: string;
  limits(scope: Readonly<ModelUsageScope>): readonly ModelUsageLimit[];
}

export const usageServices = Object.freeze({
  policy: pluginService<ModelUsagePolicy>("model-usage-policy"),
});
