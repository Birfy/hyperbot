import { groupServices, type MessageRouter } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

const router: MessageRouter = {
  route({ mentionedBotIds, memberBotIds, senderIsHuman, quotedBotId, recentBotId }) {
    if (mentionedBotIds.length || !senderIsHuman) return mentionedBotIds;
    const responder = [quotedBotId, recentBotId, memberBotIds[0]]
      .find((id): id is string => id !== undefined && memberBotIds.includes(id));
    return responder ? [responder] : [];
  },
};

export const defaultGroupRouterPlugin: HyperbotPlugin = {
  id: "default-group-router", version: "1", provides: [groupServices.router],
  activate(host) { host.provide(groupServices.router, router); },
};
