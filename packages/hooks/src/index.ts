import type { AutomationSource } from "@hyperbot/contracts";
import { runHookServices, type RunHookProvider, type RunHookSelection } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export interface RunHookRule {
  botId: string;
  userId: string;
  applicationId?: string;
  groupId?: string;
  automationSource?: AutomationSource;
  guidance?: readonly string[];
  deniedTools?: readonly string[];
}

const toolName = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function nativeRunHooksPlugin(rules: readonly RunHookRule[]): HyperbotPlugin {
  return {
    id: "agent-native-run-hooks",
    version: "1",
    contributes: [runHookServices.policies],
    activate(host) {
      if (!rules.length || rules.length > 64) throw new Error("Configure between 1 and 64 run hook rules");
      const configured = rules.map(({ guidance = [], deniedTools = [], ...scope }) => {
        if (!scope.botId || !scope.userId || (!guidance.length && !deniedTools.length)
          || guidance.length > 8 || guidance.some((part) => typeof part !== "string" || !part.trim() || part.length > 600)
          || deniedTools.length > 32 || deniedTools.some((name) => !toolName.test(name))) {
          throw new Error("Run hook rules require Bot and user IDs and bounded instructions or tool restrictions");
        }
        return { scope, guidance: [...guidance], deniedTools: [...deniedTools] };
      });
      const resolve: RunHookProvider = (scope) => {
        const selected: RunHookSelection = { guidance: [], deniedTools: [] };
        for (const rule of configured) {
          const grant = rule.scope;
          if (grant.botId !== scope.botId || grant.userId !== scope.userId
            || (grant.applicationId ?? null) !== scope.appId || (grant.groupId ?? null) !== scope.groupId
            || (grant.automationSource ?? null) !== (scope.triggerSource ?? null)) continue;
          selected.guidance.push(...rule.guidance);
          selected.deniedTools.push(...rule.deniedTools);
        }
        return selected;
      };
      host.contribute(runHookServices.policies, resolve);
    },
  };
}
