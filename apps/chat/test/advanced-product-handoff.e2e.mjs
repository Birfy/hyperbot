import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { approvalCard, browserHarness, eventually } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct } from "./advanced-product-native-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

test("HX-18 selected private quotes reach only Reviewer and the revised recommendation is the only public file", { timeout: 50_000 }, async (t) => {
  const subject = "Revise the procurement recommendation after checking the supplier quotes.";
  const task = "Review the selected purchase quotes.";
  const draft = "Procurement draft ready for Reviewer.";
  const review = "Recommendation: Birch £900, Cedar £980 including transport. Cedar is valid for 10 days.";
  const quotes = [
    { name: "Birch quote.txt", text: "supplier=Birch base=900 shipping=0 validity=14" },
    { name: "Cedar quote.txt", text: "supplier=Cedar base=950 shipping=30 validity=10" },
  ];
  let reviewer, foreign;
  const setup = await nativeProduct(t, (body) => {
    const { call, results, contextTurns } = modelTurn(body);
    const system = body.messages.filter(({ role }) => role === "system").map(({ content }) => content).join("\n");
    if (system.includes("Write a brief opening line") || !body.tools?.length && !results.length) return answer("");
    const messages = JSON.stringify(body.messages);
    if (messages.includes('"decision":"ignore|respond|intervene"')) return answer('{"decision":"respond","effort":"quick","reason":"requested"}');
    const write = (id, name, text, format = "text") => call(id, "save_text_artifact", { name, text, format });
    if (!system.includes("Check the quote totals as Reviewer")) {
      assert(messages.includes(subject));
      if (results.length < quotes.length) {
        const { name, text } = quotes[results.length];
        return write(`quote-${results.length}`, name, text);
      }
      const selected = results.map(({ content }) => /Artifact ID: ([a-f0-9-]{36})/.exec(content)?.[1]);
      assert(selected.every(Boolean));
      return call("handoff", "delegate", { bot_id: reviewer.id, instruction: task, summary: draft, artifact_ids: selected });
    }
    const context = contextTurns.find(({ input_artifacts }) => input_artifacts?.length === 2);
    assert(context && messages.includes(draft) && messages.includes(task));
    assert(!messages.includes("PRIVATE CONTACT-14"));
    if (!results.length) return call("deny-foreign", "read_artifact", { artifact_id: foreign.id });
    assert.equal(JSON.parse(results[0].content).error, "tool_read_failed");
    if (results.length <= quotes.length) {
      const file = context.input_artifacts.find(({ name }) => name === quotes[results.length - 1].name);
      return call(`read-quote-${results.length}`, "read_artifact", { artifact_id: file.id });
    }
    if (results.length === 3) {
      const observations = results.slice(1).map(({ content }) => JSON.parse(content).text);
      const parsed = observations.map((quote) => Object.fromEntries(quote.split(" ").map((field) => field.split("="))));
      const [a, b] = parsed.map(({ supplier, base, shipping, validity }) => ({ supplier, total: +base + +shipping, validity }));
      return write("revision", "Final recommendation.md",
        `# Final recommendation\n${a.supplier} £${a.total}\n${b.supplier} £${b.total} including transport\n${b.supplier} is valid for ${b.validity} days.`, "markdown");
    }
    return answer(review);
  });
  const { client, address } = setup;
  const group = await client.createGroup("Procurement reviewers");
  const other = await client.createGroup("Unrelated purchase");
  const writer = await client.createBot("Writer", "Create the private quote drafts and hand off to Reviewer.",
    { enabledTools: ["save_text_artifact"] });
  reviewer = await client.createBot("Reviewer", "Check the quote totals as Reviewer and prepare the final recommendation.",
    { enabledTools: ["save_text_artifact"] });
  await client.addMemory(writer.id, "PRIVATE CONTACT-14", { pinned: true, visibility: "private" });
  await client.addGroupMember(group.id, "bot", writer.id);
  await client.addGroupMember(group.id, "bot", reviewer.id);
  foreign = await client.uploadArtifact("Cedar quote.txt", new Blob(["Foreign supplier amounts"]), randomUUID(), other.id);
  const viewer = await client.createUser("Observer");
  const observerApp = await client.createApplication("Group viewer", ["groups"]);
  const observer = new HyperbotClient(address, await client.issueAppCredential(observerApp.id, viewer.id));
  await client.addGroupMember(group.id, "user", viewer.id);
  const { runs: [parent] } = await client.postGroupMessage(group.id, { input: subject, mentionedBotIds: [writer.id], handoffBotId: reviewer.id }, randomUUID());
  for (const quote of quotes) {
    const action = await pendingAction(client, parent.id);
    assert.equal(action.parameters.name, quote.name);
    await client.resolveAction(action.id, { decision: "approve" });
  }
  const childId = await eventually(async () => (await client.getRun(parent.id)).childRunId);
  const child = await client.getRun(childId);
  assert.deepEqual([child.botId, child.parentRunId], [reviewer.id, parent.id]);
  assert.equal(parent.botId, writer.id);
  const source = await client.listArtifacts(parent.id);
  assert.deepEqual((await client.listInputArtifacts(childId)).map(({ id }) => id).sort(), source.map(({ id }) => id).sort());
  assert.deepEqual(await observer.listInputArtifacts(childId), []);
  for (const { id } of source) await assert.rejects(observer.downloadArtifact(id), { status: 404 });

  await pendingAction(client, childId);
  const open = await browserHarness(t, address, setup.token);
  const { page } = await open("HX-18", `/#group/${group.id}`);
  const taskCard = page.locator(`[data-run-id="${childId}"]`);
  await approvalCard(taskCard).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(client, parent.id)).state, "succeeded");
  assert.equal((await finish(client, childId)).output, review);
  const [file] = await client.listArtifacts(childId);
  await assert.rejects(observer.downloadArtifact(file.id), { status: 404 });
  await taskCard.getByRole("button", { name: "Share with the group" }).click();
  await eventually(async () => (await observer.listGroupArtifacts(group.id)).some(({ id }) => id === file.id));
  assert.equal(await (await observer.downloadArtifact(file.id)).text(),
    "# Final recommendation\nBirch £900\nCedar £980 including transport\nCedar is valid for 10 days.");
  assert.deepEqual((await observer.listGroupArtifacts(group.id)).map(({ id }) => id), [file.id]);
  assert.equal((await observer.listGroupMessages(group.id)).find(({ text }) => text === review).authorId, reviewer.id);
});
