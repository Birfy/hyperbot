import type { AutomationSource } from "@hyperbot/contracts";
import { steeringServices, type ToolScope } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export const defaultSteeringPlugin: HyperbotPlugin = {
  id: "default-run-steering",
  version: "1",
  provides: [steeringServices.policy],
  activate(host) {
    host.provide(steeringServices.policy, {
      id: "default-run-steering", version: "1",
      permits: (scope) => !scope.triggerSource,
    });
  },
};

export interface SteeringGrant {
  botId: string;
  userId: string;
  applicationId?: string;
  groupId?: string;
  automationSource?: AutomationSource;
}

export function nativeSteeringPlugin(grants: readonly SteeringGrant[]): HyperbotPlugin {
  return {
    id: "agent-native-steering",
    version: "1",
    provides: [steeringServices.policy],
    activate(host) {
      if (!grants.length || grants.length > 64 || grants.some(({ botId, userId }) => !botId || !userId)) {
        throw new Error("Configure 1 to 64 run steering grants with Bot and user IDs");
      }
      const rules = grants.map((grant) => ({ ...grant }));
      host.provide(steeringServices.policy, {
        id: "agent-native-steering",
        version: "1",
        permits(scope: Readonly<ToolScope>) {
          return rules.some((rule) => rule.botId === scope.botId && rule.userId === scope.userId
            && (rule.applicationId ?? null) === scope.appId && (rule.groupId ?? null) === scope.groupId
            && (rule.automationSource ?? null) === (scope.triggerSource ?? null));
        },
      });
    },
  };
}
