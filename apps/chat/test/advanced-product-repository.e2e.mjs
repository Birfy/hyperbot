import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { approvalCard, browserHarness } from "./advanced-product-fixture.mjs";
import { answer, modelTurn, nativeProduct } from "./advanced-product-native-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

const exec = promisify(execFile);
const consumer = `export function distinct(events, options = {}) {
  const keys = new Set();
  return events.filter((event) => {
    const id = event.orderId;
    if (keys.has(id)) return false;
    keys.add(id);
    return options.includeCancelled === true || event.state !== "cancelled";
  });
}
`;
const testBase = `import assert from "node:assert/strict";
import test from "node:test";
import { distinct } from "./orders.mjs";
`;
const integration = `test("deduplicate event IDs while retaining valid updates", () => {
  const events = [
    { eventId: "e1", orderId: "o1", state: "open" },
    { eventId: "e2", orderId: "o1", state: "shipped" },
    { eventId: "e2", orderId: "o1", state: "shipped" },
    { eventId: "e3", orderId: "o7", state: "cancelled" },
  ];
  assert.deepEqual(distinct(events).map(({ eventId }) => eventId), ["e1", "e2"]);
  assert.deepEqual(distinct(events, { includeCancelled: true }).map(({ eventId }) => eventId), ["e1", "e2", "e3"]);
});
`;
const upstreamTest = 'test("upstream preserves empty-result compatibility", () => assert.deepEqual(distinct([], {}), []));\n';

test("HX-06 stale approval cannot open a PR after the target branch changes, and a tested replacement preserves upstream changes", { timeout: 55_000 }, async (t) => {
  let repository, intentLog, working;
  const title = "Deduplicate events by event ID";
  const setup = await nativeProduct(t, (body) => {
    const { call, results, contextTurns } = modelTurn(body);
    if (!results.length) return call("inspect", "inspect_order_repository", {});
    const plan = JSON.parse(results[0].content);
    if (results.length === 1) {
      const current = contextTurns.some(({ current_request }) => current_request.includes("Keep the API arguments unchanged"));
      return call("review-pr", "submit_order_pr", { base: plan.head, title, integration: current });
    }
    const result = results.at(-1).content;
    if (result.includes("target_head_moved")) return answer("The approved plan is stale because the target branch moved.");
    const receipt = JSON.parse(result);
    assert.equal(receipt.testExit, 0);
    return answer(`Review request ${receipt.number} opened from ${receipt.base} after the integration tests passed.`);
  }, {
    async configure({ directory }) {
      repository = join(directory, "orders");
      working = join(directory, "worktree");
      intentLog = join(directory, "review-receipts.jsonl");
      await mkdir(repository);
      const git = (...args) => exec("git", args, { cwd: repository, timeout: 6_000 });
      await git("init", "--initial-branch=main");
      await git("config", "user.name", "Test fixture");
      await git("config", "user.email", "fixture@example.test");
      await writeFile(join(repository, "orders.mjs"), consumer);
      await writeFile(join(repository, "orders.test.mjs"), testBase);
      await git("add", ".");
      await git("commit", "-m", "Create order deduplication fixture");

      const core = new URL("../../../packages/core/dist/index.js", import.meta.url).href;
      const module = join(directory, "order-tools.mjs");
      await writeFile(module, `import { execFile } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ToolNotDispatched, toolServices } from ${JSON.stringify(core)};
const exec = promisify(execFile);
const repo = ${JSON.stringify(repository)};
const work = ${JSON.stringify(working)};
const git = (cwd, ...args) => exec("git", args, { cwd, timeout: 6000 });
const head = async () => (await git(repo, "rev-parse", "main")).stdout.trim();
const properties = { base: { type: "string", pattern: "^[0-9a-f]{40}$" }, title: { type: "string" }, integration: { type: "boolean" } };
export default { apiVersion: 1, id: "order-review-fixture", version: "1", plugins: [{
  id: "order-tools", version: "1", contributes: [toolServices.registered], activate(host) {
    host.contribute(toolServices.registered, {
      definitions: () => [
        { name: "inspect_order_repository", version: "1", description: "Read target head and current deduplication code.", effect: "read",
          parameters: { type: "object", properties: {}, additionalProperties: false } },
        { name: "submit_order_pr", version: "1", description: "Verify the reviewed target and submit an isolated local review request.", effect: "write",
          parameters: { type: "object", properties, additionalProperties: false, required: Object.keys(properties) } }
      ],
      async execute(name, parameters) {
        if (name === "inspect_order_repository") return { content: JSON.stringify({ head: await head(), code: await readFile(join(repo, "orders.mjs"), "utf8") }) };
        const target = await head();
        if (target !== parameters.base) return { content: "target_head_moved" };
        if (!parameters.integration) throw new ToolNotDispatched("The revised plan requires an integration test");
        await git(repo, "worktree", "add", "-b", "repair-order-event-id", work, target);
        const source = await readFile(join(work, "orders.mjs"), "utf8");
        await writeFile(join(work, "orders.mjs"), source.replace("const id = event.orderId;", "const id = event.eventId;"));
        const spec = await readFile(join(work, "orders.test.mjs"), "utf8");
        await writeFile(join(work, "orders.test.mjs"), spec + ${JSON.stringify(integration)});
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const suite = await exec(process.execPath, ["--test", "--test-reporter=spec", "orders.test.mjs"], { cwd: work, timeout: 6000, env });
        if (!suite.stdout.includes("upstream preserves empty-result compatibility")) throw new Error("Missing intervening upstream test");
        await git(work, "add", ".");
        await git(work, "commit", "-m", parameters.title);
        const commit = (await git(work, "rev-parse", "HEAD")).stdout.trim();
        const receipt = { number: 1, base: target, head: commit, testExit: 0, title: parameters.title };
        await appendFile(${JSON.stringify(intentLog)}, JSON.stringify(receipt) + "\\n");
        return { content: JSON.stringify(receipt) };
      }
    });
  }
}] };\n`);
      return { HYPERBOT_PROFILE: await writeProfile(directory, [module]) };
    },
  });
  const { client } = setup;
  const bot = await client.createBot("Order repair", "Read the source and verify the target branch before opening a review.",
    { enabledTools: ["inspect_order_repository", "submit_order_pr"] });
  const conversation = await client.createConversation(bot.id);
  const old = await client.sendMessage(conversation.id, "Fix the event dedupe regression and wait for approval before opening a PR.", randomUUID());
  const stale = await pendingAction(client, old.id);
  await writeFile(join(repository, "orders.test.mjs"), testBase + upstreamTest);
  const git = (...args) => exec("git", args, { cwd: repository, timeout: 6_000 });
  await git("add", "orders.test.mjs");
  await git("commit", "-m", "Protect the existing empty input contract");
  const latest = (await git("rev-parse", "main")).stdout.trim();
  assert.notEqual(latest, stale.parameters.base);
  const open = await browserHarness(t, setup.address, setup.token);
  const { page } = await open("HX-06", `/#bot/${bot.id}/${conversation.id}`);
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  assert.match((await finish(client, old.id)).output, /stale/);
  await assert.rejects(readFile(intentLog), { code: "ENOENT" });
  const revised = await client.sendMessage(conversation.id,
    "Keep the API arguments unchanged and include an integration test. Recheck the target head before opening the PR.", randomUUID());
  const reviewed = await pendingAction(client, revised.id);
  assert.deepEqual(reviewed.parameters, { base: latest, title, integration: true });
  await approvalCard(page).getByRole("button", { name: "Allow once" }).click();
  const final = await finish(client, revised.id);
  assert.equal(final.state, "succeeded", final.error);
  assert.match(final.output, /Review request 1 opened/);
  const receipts = (await readFile(intentLog, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(receipts.length, 1);
  assert.deepEqual([receipts[0].base, receipts[0].title, receipts[0].testExit], [latest, title, 0]);
  assert.equal((await git("rev-parse", receipts[0].head + "^")).stdout.trim(), latest);
  assert((await readFile(join(working, "orders.mjs"), "utf8")).includes("distinct(events, options = {})"));
  assert.equal(await readFile(join(working, "orders.test.mjs"), "utf8"), testBase + upstreamTest + integration);
});
