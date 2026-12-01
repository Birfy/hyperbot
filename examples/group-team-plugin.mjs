import { groupRoutingPlugin } from "../packages/group-routing/dist/index.js";
import { groupTeamPlugin } from "../packages/group-team/dist/index.js";

export default {
  apiVersion: 1,
  id: "group-team-example",
  version: "1",
  plugins: [
    groupRoutingPlugin({
      select(text, members) {
        const coordinator = members[0];
        if (coordinator && text.toLowerCase().startsWith("team:")) return { kind: "coordinator", bot: coordinator.id };
      },
    }),
    groupTeamPlugin({
      id: "team-research-example", version: "1",
      plan({ coordinatorId, memberBots, text }) {
        return memberBots.filter(({ id }) => id !== coordinatorId).slice(0, 3).map(({ id, name }) => ({
          botId: id, tools: ["web_search", "fetch_webpage"],
          instruction: `Prepare a private research draft for the coordinator from ${name}'s perspective. Cite evidence and note uncertainty.\n\n${text.slice(0, 11500)}`,
        }));
      },
    }),
  ],
};
