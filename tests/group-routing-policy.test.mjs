import assert from "node:assert/strict";
import test from "node:test";
import { groupServices } from "../packages/core/dist/index.js";
import { groupRoutingPlugin } from "../packages/group-routing/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";

const participants = [{ id: "scout", name: "Scout" }, { id: "review", name: "Reviewer" }];
const message = {
  userId: "owner", appId: null, groupId: "team", text: "read",
  memberBotIds: participants.map(({ id }) => id), memberBots: participants,
  mentionedBotIds: [], senderIsHuman: true,
};

test("routing gives precedence to explicit recipients, then the policy and eligible quoted Bots", async (t) => {
  const host = await activatePlugins([
    groupRoutingPlugin({ select(text, members) {
      if (text === "quiet") return { kind: "quiet" };
      if (text === "team") return { kind: "multiple", bots: members.map(({ id }) => id) };
      if (text === "coordinate") return { kind: "coordinator", bot: members[1].id };
      if (text === "review") return { kind: "respond", bot: members[1].id };
    } }),
  ]);
  t.after(() => host.close());
  const { route } = host.require(groupServices.router);
  assert.deepEqual(route({ ...message, text: "quiet", mentionedBotIds: ["scout"] }), ["scout"]);
  assert.deepEqual(route({ ...message, senderIsHuman: false }), { kind: "quiet", botIds: [] });
  assert.deepEqual(route({ ...message, text: "quiet" }), { kind: "quiet", botIds: [] });
  assert.deepEqual(route({ ...message, text: "team" }), { kind: "multiple", botIds: ["scout", "review"] });
  assert.deepEqual(route({ ...message, text: "coordinate" }), { kind: "coordinator", botIds: ["review"] });
  assert.deepEqual(route({ ...message, text: "review" }), { kind: "respond", botIds: ["review"] });
  assert.deepEqual(route({ ...message, quotedBotId: "review" }), { kind: "respond", botIds: ["review"] });
  assert.deepEqual(route({ ...message, quotedBotId: "removed" }), { kind: "respond", botIds: ["scout"] });
});

test("quiet fallback and the empty group produce no implicit work", async (t) => {
  const quiet = await activatePlugins([groupRoutingPlugin({ fallback: "quiet" })]);
  const defaultRouter = await activatePlugins([groupRoutingPlugin()]);
  t.after(async () => { await quiet.close(); await defaultRouter.close(); });
  assert.deepEqual(quiet.require(groupServices.router).route(message), { kind: "quiet", botIds: [] });
  assert.deepEqual(defaultRouter.require(groupServices.router).route({ ...message, memberBots: [], memberBotIds: [] }),
    { kind: "quiet", botIds: [] });
});
