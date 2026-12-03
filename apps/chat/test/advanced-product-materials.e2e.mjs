import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { approvalCard, browserHarness } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct } from "./advanced-product-native-fixture.mjs";
import { officeProduct, runOffice } from "./advanced-product-office-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

async function reviewWorkspace(admin, address) {
  const author = await admin.createUser("Source records owner");
  const reviewer = await admin.createUser("Authorized reviewer");
  const sourceApp = await admin.createApplication("Record collection", ["bots"]);
  const reviewApp = await admin.createApplication("Review workbench", ["bots"]);
  const wrongApp = await admin.createApplication("Unrelated workbench", ["bots"]);
  const owner = new HyperbotClient(address, await admin.issueAppCredential(sourceApp.id, author.id));
  const credential = await admin.issueAppCredential(reviewApp.id, reviewer.id);
  return { owner, credential, reviewApp, reviewer,
    client: new HyperbotClient(address, credential),
    outsider: new HyperbotClient(address, await admin.issueAppCredential(wrongApp.id, reviewer.id)),
  };
}

test("HX-23 a long finance manual stays paginated and task-scoped when invoice permission is revoked and regranted", { timeout: 50_000 }, async (t) => {
  const input = "Compare the finance policy against this week's invoices.";
  const retry = "Continue the finance audit now that the invoices have been regranted.";
  const separateTask = "Try to read the old finance manual page in a separate task.";
  const reads = [];
  let manualId;
  const setup = await nativeProduct(t, (body) => {
    const { call, context, results } = modelTurn(body);
    const requested = context.current_request;
    if (requested === separateTask) {
      if (!results.length) return call("outside", "read_artifact", { artifact_id: manualId, offset: 1000 });
      assert.equal(JSON.parse(results.at(-1).content).error, "tool_read_failed");
      assert(!results.at(-1).content.includes("Maintenance exception"));
      return answer("The old page is unavailable to this task.");
    }
    const ids = Object.fromEntries(context.input_artifacts.map(({ id, name }) => [name, id]));
    const pages = results.filter(({ tool_call_id }) => tool_call_id.startsWith("manual-"));
    const pause = results.find(({ tool_call_id }) => tool_call_id === "invoice-confirmation");
    const invoices = results.find(({ tool_call_id }) => tool_call_id === "invoice");
    if (!pages.length) return call("manual-0", "read_artifact", { artifact_id: ids["finance-policy.txt"] });
    const data = JSON.parse(pages.at(-1).content);
    if (!pause && pages.length === 1) return call("invoice-confirmation", "ask_user",
      { question: "Continue with the authorized invoices?", options: ["Continue", "Stop"] });
    if (data.next_offset !== null) return call(`manual-${data.next_offset}`, "read_artifact",
      { artifact_id: ids["finance-policy.txt"], offset: data.next_offset });
    if (!invoices) {
      reads.push(requested);
      return call("invoice", "read_artifact", { artifact_id: ids["invoices.json"] });
    }
    const plain = pages.map(({ content }) => JSON.parse(content).text).join("");
    const standard = Number(/Standard limit: (\d+)/.exec(plain)[1]);
    const special = Number(/Maintenance exception: (\d+)/.exec(plain)[1]);
    const orders = JSON.parse(JSON.parse(invoices.content).text);
    const eligible = orders.filter(({ kind, amount }) => amount > (kind === "maintenance" ? special : standard));
    const repair = orders.find(({ kind, amount }) => kind === "maintenance" && amount < special);
    return answer(`Excess orders: ${eligible.map(({ amount }) => "£" + amount).join(", ")}. Excluded £${repair.amount}: maintenance limit £${special} (finance-policy.txt, page ${pages.length}).`);
  });
  const workspace = await reviewWorkspace(setup.client, setup.address);
  const { owner, client, reviewApp, reviewer, credential, outsider } = workspace;
  const bot = await client.createBot("Invoice reviewer", "Read only the supplied policy pages and invoices.",
    { enabledTools: ["ask_user"] });
  const text = "Standard limit: 800.\n" + "Policy operational details. ".repeat(110) + "\nMaintenance exception: 1200.";
  const manual = await owner.uploadArtifact("finance-policy.txt", new Blob([text]), randomUUID());
  manualId = manual.id;
  const invoices = await owner.uploadArtifact("invoices.json", new Blob([JSON.stringify([
    { kind: "ordinary", amount: 900 }, { kind: "maintenance", amount: 1000 }, { kind: "maintenance", amount: 1300 },
  ])]), randomUUID());
  const grant = (id) => owner.shareArtifact(id, reviewApp.id, reviewer.id);
  await grant(manual.id);
  const original = await grant(invoices.id);
  const review = await client.createConversation(bot.id);
  const attach = (input) => client.postMessage(review.id, { input, artifactIds: [manual.id, invoices.id] }, randomUUID());
  const { runs: [first] } = await attach(input);
  const old = await pendingAction(client, first.id);
  assert.deepEqual(reads, []);
  await owner.revokeArtifactShare(invoices.id, original.id);
  await assert.rejects(client.downloadArtifact(invoices.id), { status: 404 });
  await client.resolveAction(old.id, { decision: "answer", text: "Continue" });
  assert.equal((await finish(client, first.id)).error, "input_artifact_context_unavailable");
  assert.deepEqual(reads, []);
  await assert.rejects(attach(retry), { status: 404, code: "artifact_not_found" });
  await grant(invoices.id);
  await assert.rejects(outsider.downloadArtifact(invoices.id), { status: 404 });

  const other = await client.createConversation(bot.id);
  const dummy = await client.uploadArtifact("irrelevant.txt", new Blob(["No finance policy."]), randomUUID());
  const { runs: [external] } = await client.postMessage(other.id, { input: separateTask, artifactIds: [dummy.id] }, randomUUID());
  assert.equal((await finish(client, external.id)).output, "The old page is unavailable to this task.");
  const { runs: [current] } = await attach(retry);
  await pendingAction(client, current.id);
  const open = await browserHarness(t, setup.address, credential);
  const { page } = await open("HX-23", `/#bot/${bot.id}/${review.id}`);
  const confirmation = page.getByRole("region", { name: "Your answer is needed" });
  await confirmation.getByRole("button", { name: "Continue", exact: true }).click();
  assert.equal((await finish(client, current.id)).output,
    "Excess orders: £900, £1300. Excluded £1000: maintenance limit £1200 (finance-policy.txt, page 4).");
  assert.deepEqual(reads, [retry]);
});

test("HX-37 quoted and uploaded same-name workbooks use distinct IDs and regranted files yield the verified diff", { timeout: 55_000 }, async (t) => {
  const prior = "Keep this revision for comparison.";
  const quotedOnly = "Try reading the quoted workbook without reattaching it.";
  const original = "Compare the quoted revision and the just-uploaded workbook.";
  const retry = "Review both authorized budget workbooks again.";
  const lines = [
    [["B1", 10], ["B2", 30], ["B3", 40], ["B4", 50]],
    [["B1", 10], ["B2", 35], ["B4", 48], ["B5", 21], ["B6", 22], ["B7", 23]],
  ];
  let oldFile, newFile, quoted;
  const reads = [];
  const setup = await officeProduct(t, (body) => {
    const { call, results, contextTurns } = modelTurn(body);
    const input = contextTurns.findLast(({ current_request }) => [prior, quotedOnly, original, retry].includes(current_request));
    assert(input);
    if (input.current_request === prior) return answer("Revision recorded.");
    if (!results.length) return call("older", "read_artifact", { artifact_id: oldFile.id });
    if (input.current_request === quotedOnly) {
      assert.equal(JSON.parse(results[0].content).error, "tool_read_failed");
      return answer("A quote does not authorize reading its old file.");
    }
    assert.equal(input.quoted_message.messageId, quoted.id);
    const readBudget = (result) => {
      const pairs = [...JSON.parse(result.content).text.matchAll(/\b(B\d+)\b[^\d\n]+(\d+)/g)];
      assert(pairs.length > 0);
      return new Map(pairs.map(([, key, amount]) => [key, Number(amount)]));
    };
    const old = readBudget(results[0]);
    if (results.length === 1) return call("consent", "ask_user",
      { question: "Please confirm access to the second workbook.", options: ["Compare now", "Stop"] });
    if (results.length === 2) {
      reads.push(newFile.id);
      return call("newer", "read_artifact", { artifact_id: newFile.id });
    }
    if (results.length === 3) {
      const next = readBudget(results[2]);
      const rows = [["ID", "Change", "Previous", "Current"]];
      for (const [id, value] of old) {
        if (!next.has(id)) rows.push([id, "Removed", value, null]);
        else if (next.get(id) !== value) rows.push([id, "Changed", value, next.get(id)]);
      }
      for (const [id, value] of next) if (!old.has(id)) rows.push([id, "Added", null, value]);
      return call("diff", "generate_office_file",
        { name: "budget-diff.xlsx", spec: { sheets: [{ name: "Changes", rows }] } });
    }
    return answer("Three additions, one removal, and two price changes.");
  });
  const { owner, client, reviewer, reviewApp, outsider, credential } = await reviewWorkspace(setup.client, setup.address);
  const scope = async (rows) => (await setup.bytes("budget.xlsx", { sheets: [{ name: "Budget", rows: [["Item", "Amount"], ...rows] }] })).bytes;
  const before = await scope(lines[0]);
  const after = await scope(lines[1]);
  oldFile = await owner.uploadArtifact("budget.xlsx", new Blob([before]), randomUUID());
  newFile = await owner.uploadArtifact("budget.xlsx", new Blob([after]), randomUUID());
  assert.notEqual(oldFile.id, newFile.id);
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.notEqual(hash(before), hash(after));
  const grant = (id) => owner.shareArtifact(id, reviewApp.id, reviewer.id);
  await grant(oldFile.id);
  const newGrant = await grant(newFile.id);
  const bot = await client.createBot("Budget reviewer", "Read by attachment ID and ask before generating the diff.",
    { enabledTools: ["generate_office_file", "ask_user"] });
  const convo = await client.createConversation(bot.id);
  const originalDispatch = await client.postMessage(convo.id, { input: prior, artifactIds: [oldFile.id] }, randomUUID());
  quoted = originalDispatch.message;
  await finish(client, originalDispatch.runs[0].id);
  const post = (input, artifactIds) => client.postMessage(convo.id, { input, replyToMessageId: quoted.id, artifactIds }, randomUUID());
  const without = await post(quotedOnly, [newFile.id]);
  assert.equal((await finish(client, without.runs[0].id)).output, "A quote does not authorize reading its old file.");

  const first = (await post(original, [oldFile.id, newFile.id])).runs[0];
  const pending = await pendingAction(client, first.id);
  await owner.revokeArtifactShare(newFile.id, newGrant.id);
  await client.resolveAction(pending.id, { decision: "answer", text: "Compare now" });
  assert.equal((await finish(client, first.id)).error, "input_artifact_context_unavailable");
  assert.deepEqual(await client.listArtifacts(first.id), []);
  assert.deepEqual(reads, []);
  await grant(newFile.id);
  await assert.rejects(outsider.downloadArtifact(newFile.id), { status: 404 });

  const resumed = (await post(retry, [oldFile.id, newFile.id])).runs[0];
  const open = await browserHarness(t, setup.address, credential);
  const { page } = await open("HX-37", `/#bot/${bot.id}/${convo.id}`);
  await page.getByRole("region", { name: "Your answer is needed" }).getByRole("button", { name: "Compare now" }).click();
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(client, resumed.id)).output, "Three additions, one removal, and two price changes.");
  assert.deepEqual(reads, [newFile.id]);
  const [generated] = await client.listArtifacts(resumed.id);
  const diff = await setup.downloadFrom(client, generated);
  assert.deepEqual((await runOffice("inspect", diff)).Changes.slice(1), [
    ["B2", "Changed", 30, 35], ["B3", "Removed", 40, null], ["B4", "Changed", 50, 48],
    ["B5", "Added", null, 21], ["B6", "Added", null, 22], ["B7", "Added", null, 23],
  ]);
});
