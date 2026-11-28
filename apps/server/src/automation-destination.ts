import type { AutomationDestination } from "@hyperbot/contracts";
import { field, value } from "./http.js";

export function parseAutomationDestination(body: unknown, botId: string): AutomationDestination | undefined {
  const groupId = field(body, "groupId", 64);
  const conversationId = field(body, "conversationId", 64);
  const handoffBotId = field(body, "handoffBotId", 64);
  if ((value(body, "groupId") !== undefined && !groupId)
    || (value(body, "conversationId") !== undefined && !conversationId)
    || (value(body, "handoffBotId") !== undefined && !handoffBotId)
    || (conversationId && groupId)
    || (handoffBotId && (!groupId || handoffBotId === botId))) return undefined;
  return { groupId, conversationId, handoffBotId };
}
