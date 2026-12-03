import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { bulletinUri, mcpFixture, resourceToolName } from "../../../tests/support/mcp.mjs";
import { approvalCard, browserHarness } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct } from "./advanced-product-native-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

test("HX-29 a revised MCP bulletin schema requires new approval for the original project and two notes", { timeout: 45_000 }, async (t) => {
  const title = "Publish audit notes in the alpha bulletin";
  const entries = ["The release receipt was verified.", "The audit log is available to project members."];
  let bulletin;
  const { address, client, token, boot } = await nativeProduct(t, (body) => {
    const { call, results } = modelTurn(body);
    if (!results.length) return call("audit_revision", resourceToolName, {});
    assert.match(results[0].content, /ALPHA revision 17/);
    if (results.length === 1) return call("audit_current", "mcp_bulletin_read", {});
    assert.match(results[1].content, /ALPHA revision 17/);
    if (results.length === 2) {
      const current = body.tools.find(({ function: tool }) => tool.name === "mcp_bulletin_append");
      const args = current.function.parameters.properties.project ? { project: "alpha", entries } : { text: entries.join("\n") };
      return call("audit_write", "mcp_bulletin_append", args);
    }
    return answer(`ALPHA revision 17. ${results.at(-1).content}`);
  }, {
    async configure({ directory, onClose }) {
      bulletin = await mcpFixture(directory, { audit: true, withResource: true, output: "ALPHA revision 17" });
      onClose(() => new Promise((resolve) => bulletin.server.close(resolve)));
      return { HYPERBOT_PROFILE: bulletin.profile, HYPERBOT_DB: bulletin.database };
    },
  });
  const conversation = await client.createConversation(bulletin.allowed.id);
  const old = await client.sendMessage(conversation.id, title, randomUUID());
  const open = await browserHarness(t, address, token);
  const { page } = await open("HX-29", `/#bot/${bulletin.allowed.id}/${conversation.id}`);
  await pendingAction(client, old.id);
  await approvalCard(page).getByText("mcp_bulletin_append", { exact: true }).waitFor();
  assert.deepEqual(bulletin.state.writes, []);
  bulletin.state.schemaChanged = true;
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  assert.match((await finish(client, old.id)).output, /ALPHA revision 17.*tool definition changed/i);
  assert.deepEqual(bulletin.state.writes, []);

  const fresh = await boot();
  const revised = await fresh.client.sendMessage(conversation.id, title + " using the current contract.", randomUUID());
  const action = await pendingAction(fresh.client, revised.id);
  assert.deepEqual(action.parameters, { project: "alpha", entries });
  const openFresh = await browserHarness(t, fresh.address, token);
  const updated = await openFresh("HX-29-revised", `/#bot/${bulletin.allowed.id}/${conversation.id}`);
  await approvalCard(updated.page).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(fresh.client, revised.id)).output, "ALPHA revision 17. Bulletin updated.");
  assert.deepEqual(bulletin.state.writes, [{ project: "alpha", entries }]);
  assert.deepEqual(bulletin.state.resourceReads, [bulletinUri, bulletinUri]);
  assert.equal(bulletin.state.reads, 2);
});
