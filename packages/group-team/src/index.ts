import { groupServices, type GroupTeamPlanner } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export function groupTeamPlugin(planner: Readonly<GroupTeamPlanner>): HyperbotPlugin {
  if (![planner.id, planner.version].every(value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value))
      || typeof planner.plan !== "function") {
    throw new Error("Group team planner needs a stable ID, version and plan method");
  }
  return {
    id: "group-team", version: "1", provides: [groupServices.team],
    activate(host) { host.provide(groupServices.team, planner); },
  };
}
