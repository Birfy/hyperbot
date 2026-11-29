import { automationServices, conversationScheduleTool, toolServices, ToolNotDispatched,
  type BoundTool, type ToolScope } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

const offer: BoundTool = {
  binding: "conversation-schedule-v1",
  definition: {
    name: conversationScheduleTool,
    version: "1",
    description: "Request user approval to schedule explicitly requested future work or a reminder in this conversation. "
      + "Use the user's local time and IANA time zone. Ask the user when the time or zone is unclear. "
      + "Make the future instruction self-contained. Confirm scheduling only after the tool reports success.",
    effect: "write",
    parameters: {
      type: "object", additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1, maxLength: 100 },
        instruction: { type: "string", minLength: 1, maxLength: 8000 },
        startAtLocal: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$", description: "Local date and time without an offset, YYYY-MM-DDTHH:mm." },
        timeZone: { type: "string", minLength: 1, maxLength: 64, description: "IANA time zone, for example Asia/Shanghai or UTC." },
        cadence: { enum: ["once", "daily", "weekly", "weekdays"] },
      },
      required: ["name", "instruction", "startAtLocal", "timeZone", "cadence"],
    },
  },
};

export function conversationSchedulesPlugin({ botIds }: { botIds: readonly string[] }): HyperbotPlugin {
  const { conversationSchedules, scheduleRunner } = automationServices;
  return {
    id: "conversation-schedules", version: "1",
    requires: [conversationSchedules, scheduleRunner],
    contributes: [toolServices.scoped],
    activate(host) {
      if (!Array.isArray(botIds) || !botIds.length || botIds.some((id) => typeof id !== "string" || !/^[\w-]{1,64}$/.test(id))) {
        throw new Error("Conversation schedules require one or more Bot IDs");
      }
      const allowedBots = new Set(botIds);
      const schedules = host.require(conversationSchedules);
      const permits = (scope: ToolScope) => allowedBots.has(scope.botId) && schedules.accepts(scope);
      host.contribute(toolServices.scoped, {
        definitions: (scope) => permits(scope) ? [offer] : [],
        async execute(tool, _parameters, context) {
          if (tool.binding !== offer.binding || !permits(context)) throw new ToolNotDispatched("The schedule is no longer authorized.");
          return { content: schedules.register(context) };
        },
      });
    },
  };
}
