const featureIds = [
  "subagents", "session-search", "group-chat", "bot-handoff", "bot-memory", "schedules", "webhooks",
  "desktop-cua", "app-connections", "connector-triggers", "context-history", "local-tools", "run-steering",
] as const;

export type OptionalFeature = typeof featureIds[number];

export class FeatureSwitches {
  private readonly disabled = new Set<string>();

  constructor(config = "") {
    for (const entry of config.split(",")) {
      const feature = entry.trim();
      if (!feature) continue;
      if (!featureIds.some((known) => known === feature)) throw new Error(`Unknown optional feature: ${feature}`);
      this.disabled.add(feature);
    }
  }

  enabled(feature: OptionalFeature): boolean {
    if (this.disabled.has(feature)) return false;
    if (feature === "bot-handoff") return this.enabled("group-chat");
    if (feature === "connector-triggers") return this.enabled("app-connections");
    return true;
  }

  destination(groupId?: string | null, handoffBotId?: string | null): OptionalFeature | undefined {
    if (groupId && !this.enabled("group-chat")) return "group-chat";
    if (handoffBotId && !this.enabled("bot-handoff")) return "bot-handoff";
  }
}

export function disabledRunCode(feature: OptionalFeature) {
  return `${feature.replaceAll("-", "_")}_unavailable`;
}
