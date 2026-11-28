import type { FastifyInstance, FastifyReply } from "fastify";

const featureIds = [
  "group-chat", "bot-handoff", "bot-memory", "schedules", "webhooks",
  "desktop-cua", "app-connections", "connector-triggers", "context-history", "local-tools",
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

export function featureUnavailable(reply: FastifyReply, feature: OptionalFeature) {
  return reply.code(503).send({ error: "capability_unavailable", feature });
}

export function disabledRunCode(feature: OptionalFeature) {
  return `${feature.replaceAll("-", "_")}_unavailable`;
}

export function registerUnavailable(app: FastifyInstance, feature: OptionalFeature, ...prefixes: string[]): void {
  const unavailable = async (_request: unknown, reply: FastifyReply) => featureUnavailable(reply, feature);
  for (const prefix of prefixes) {
    app.all(prefix, unavailable);
    app.all(`${prefix}/*`, unavailable);
  }
}
