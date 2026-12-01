import { groupServices, type MessageRouter } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

type Participant = Readonly<{ id: string; name: string }>;
export type GroupRoutingSelection =
  | { kind: "quiet" }
  | { kind: "respond" | "coordinator"; bot: string }
  | { kind: "multiple"; bots: readonly string[] };
export interface GroupRoutingOptions {
  select?: (text: string, members: readonly Participant[]) => GroupRoutingSelection | undefined;
  fallback?: "quiet" | "first";
}

export function groupRoutingPlugin({ select, fallback = "first" }: GroupRoutingOptions = {}): HyperbotPlugin {
  const router: MessageRouter = {
    route({ text, mentionedBotIds, memberBots, memberBotIds, quotedBotId, senderIsHuman }) {
      if (mentionedBotIds.length) return mentionedBotIds;
      if (!senderIsHuman) return { kind: "quiet", botIds: [] };
      const selection = select?.(text, memberBots);
      if (selection?.kind === "quiet") return { kind: "quiet", botIds: [] };
      if (selection?.kind === "multiple") return { kind: "multiple", botIds: [...selection.bots] };
      if (selection) return { kind: selection.kind, botIds: [selection.bot] };
      const responder = quotedBotId && memberBotIds.includes(quotedBotId)
        ? quotedBotId : fallback === "first" ? memberBotIds[0] : undefined;
      return responder ? { kind: "respond", botIds: [responder] } : { kind: "quiet", botIds: [] };
    },
  };
  return {
    id: "group-routing", version: "1",
    provides: [groupServices.router],
    activate(host) { host.provide(groupServices.router, router); },
  };
}
