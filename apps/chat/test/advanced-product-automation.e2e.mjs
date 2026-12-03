import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { ComposioProvider, readConnectorPolicy } from "../../../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../../../packages/composio/dist/index.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { faultProxy, finish, fixture, pendingAction, token } from "./advanced-sdk-fixture.mjs";
import { approvalCard, approvalForFile, browserHarness, completed, eventually } from "./advanced-product-fixture.mjs";

test("HX-45 Webhook rotation survives response loss and preserves group delivery receipts", { timeout: 36_000 }, async (t) => {
  const started = [];
  const { address, boot, client } = await fixture(t, {
    async execute({ runId, input }) {
      started.push(runId);
      return completed(runId, `Release reviewed: ${JSON.parse(input).webhook_data.version}`);
    },
  });
  const group = await client.createGroup("Release status");
  const bot = await client.createBot("Release reporter", "Report approved release events.");
  await client.addGroupMember(group.id, "bot", bot.id);
  const original = await client.createWebhook({ name: "Repository releases", botId: bot.id, groupId: group.id,
    instruction: "Review the release", payloadFields: ["version"] }, randomUUID());
  const { rule } = original;

  const deliver = async (target, secret, id, version) => {
    const body = JSON.stringify({ version });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret).update(`${timestamp}\n${id}\n${body}`).digest("hex");
    const response = await fetch(new URL(`/v1/hooks/${rule.id}`, target), {
      method: "POST", body, headers: { "content-type": "application/json", "x-hyperbot-event-id": id,
        "x-hyperbot-timestamp": timestamp, "x-hyperbot-signature": `v1=${signature}` },
    });
    return { status: response.status, receipt: await response.json() };
  };
  const existing = await deliver(address, original.secret, "release-1", "v1");
  assert.equal(existing.status, 202);
  assert.equal((await finish(client, existing.receipt.runId)).state, "succeeded");

  const rotation = { idempotencyKey: randomUUID(), replacement: randomBytes(32).toString("hex") };
  const proxy = await faultProxy(t, address, new Map([
    [`POST /v1/webhooks/${rule.id}/rotate-secret`, ["drop-receipt"]],
  ]));
  await assert.rejects(proxy.rotateWebhookSecret(rule.id, rotation), TypeError);
  const reopened = await boot();
  const controller = new HyperbotClient(reopened, token);
  const replacement = await controller.rotateWebhookSecret(rule.id, rotation);
  assert.equal(replacement === rotation.replacement, true, "The client recovered the replacement");
  const replay = await deliver(reopened, replacement, "release-1", "v1");
  assert.deepEqual(replay, { status: 200, receipt: { runId: existing.receipt.runId, duplicate: true } });
  assert.equal((await deliver(reopened, replacement, "release-1", "changed")).status, 409);
  assert.equal((await deliver(reopened, original.secret, "release-2", "v2")).status, 401);
  const current = await deliver(reopened, replacement, "release-3", "v3");
  assert.equal(current.status, 202);
  assert.equal((await finish(controller, current.receipt.runId)).state, "succeeded");
  assert.equal((await deliver(reopened, replacement, "release-3", "v3")).status, 200);
  assert.deepEqual((await controller.webhookHistory(rule.id)).map(({ runId }) => runId), [current.receipt.runId, existing.receipt.runId]);
  assert.deepEqual(started, [existing.receipt.runId, current.receipt.runId]);

  const open = await browserHarness(t, reopened);
  const { page } = await open("HX-45", `/#group/${group.id}`);
  for (const version of ["v1", "v3"]) {
    const text = page.getByText(`Release reviewed: ${version}`, { exact: true });
    await text.waitFor();
    assert.equal(await text.count(), 1);
  }
  assert.equal(await page.getByText("Release reviewed: v2", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Automations", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Automations" });
  await panel.getByRole("tab", { name: "Webhooks" }).click();
  await panel.getByText(rule.name, { exact: true }).waitFor();
  const rendered = await page.content();
  assert.equal(rendered.includes(original.secret) || rendered.includes(replacement), false, "Saved credentials must not be rendered");
  t.diagnostic(JSON.stringify({ retainedRun: existing.receipt.runId, newRun: current.receipt.runId, rule: rule.id }));
});

test("HX-46 Composio rebinding keeps previous deliveries scoped to the original group", { timeout: 28_000 }, async (t) => {
  const secret = randomBytes(32).toString("base64");
  const slug = "GITHUB_COMMIT_EVENT";
  const configId = "fixture-github";
  const remoteAccount = "fixture-repo-account";
  const destinations = new Map();
  const modelCalls = [];
  const verifier = new ComposioSdkTransport("loopback-test-only");
  let link;
  const { address, client } = await fixture(t, {
    async execute({ runId, input }) {
      const { webhook_data } = JSON.parse(input);
      modelCalls.push([runId, webhook_data.version]);
      return completed(runId, `Repository event: ${webhook_data.version}`);
    },
  }, { configure(store) {
    return { connector: new ComposioProvider(store, {
      async link(userId, authConfigId, callbackUrl) {
        link = { userId, authConfigId, callbackUrl };
        return { remoteId: remoteAccount, url: "https://example.test/authorize" };
      },
      async isActive(account) { return account.remoteId === remoteAccount && account.userId === link.userId && account.authConfigId === configId; },
      async createTrigger(account, trigger, config, allowed) {
        assert.equal(allowed(), true);
        assert.equal(account.remoteId, remoteAccount);
        assert.equal(trigger, slug);
        const remote = `fixture-${config.repo}`;
        destinations.set(remote, config);
        return remote;
      },
      async disableTrigger(remote) { destinations.delete(remote); },
      async verifyEvent(...args) { return verifier.verifyEvent(...args); },
    }, readConnectorPolicy(JSON.stringify({ github: { authConfigId: configId, tools: {}, triggers: [slug] } })),
    new URL("https://example.test"), secret) };
  } });
  await client.connectToolkit("github");
  const callback = new URL(link.callbackUrl);
  const local = new URL(callback.pathname + callback.search, address);
  local.searchParams.set("status", "success");
  local.searchParams.set("connected_account_id", remoteAccount);
  const linked = await fetch(local);
  assert.equal(linked.status, 200);
  await linked.body.cancel();
  const [connection] = await client.listConnections();

  const bot = await client.createBot("Repository status", "Report repository events.");
  const old = await client.createGroup("Old status group");
  const current = await client.createGroup("Release group");
  for (const group of [old, current]) await client.addGroupMember(group.id, "bot", bot.id);
  const reader = await client.createApplication("Group reader", ["groups"]);
  const viewers = [];
  for (const group of [old, current]) {
    const member = await client.createUser(group.name + " member");
    const sdk = new HyperbotClient(address, await client.issueAppCredential(reader.id, member.id));
    await client.addGroupMember(group.id, "user", member.id);
    viewers.push(sdk);
  }
  const [oldViewer, newViewer] = viewers;
  const cases = [];
  for (const order of [["replay", "late", "current"], ["current", "late", "replay"]]) {
    const repo = randomUUID();
    const version = repo.slice(0, 8);
    const remote = `fixture-${repo}`;
    const spec = { connectionId: connection.id, trigger: slug, triggerConfig: { owner: "fixture", repo },
      botId: bot.id, groupId: old.id, name: "Previous subscription", instruction: "Review event", payloadFields: ["version"] };
    function eventBody(kind, occurredAt) {
      return JSON.stringify({ id: `${repo}-${kind}`, type: "composio.trigger.message", data: { version: `${version}-${kind}` },
        timestamp: new Date(occurredAt).toISOString(),
        metadata: { log_id: kind, trigger_slug: slug, trigger_id: remote, connected_account_id: remoteAccount,
          auth_config_id: configId, user_id: link.userId } });
    }
    async function deliver(body) {
      const { id } = JSON.parse(body);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const digest = createHmac("sha256", secret).update(`${id}.${timestamp}.${body}`).digest("base64");
      return fetch(new URL("/v1/hooks/composio", address), { method: "POST", body, headers: {
        "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${digest}`, "x-composio-webhook-version": "V3",
      } });
    }

    const binding = await client.createConnectorTrigger(spec, randomUUID());
    const happened = Date.now() - 3000;
    const past = eventBody("previous", happened);
    const accepted = await deliver(past);
    assert.equal(accepted.status, 202);
    const previous = await finish(client, (await accepted.json()).runId);
    assert.equal(previous.groupId, old.id);
    await client.disableConnectorTrigger(binding.id);
    assert.equal(destinations.has(remote), false);
    const rebound = await client.createConnectorTrigger({ ...spec, groupId: current.id, name: "Release subscription" }, randomUUID());
    assert.deepEqual([rebound.id, rebound.groupId], [binding.id, current.id]);
    assert.equal(destinations.has(remote), true);
    const late = eventBody("late", happened + 500);
    const fresh = eventBody("fresh", Date.now() + 500);
    let next;
    for (const kind of order) {
      const reply = await deliver({ replay: past, late, current: fresh }[kind]);
      if (kind === "replay") {
        assert.equal(reply.status, 200);
        assert.deepEqual(await reply.json(), { runId: previous.id, duplicate: true });
      } else if (kind === "late") {
        assert.equal(reply.status, 204);
      } else {
        assert.equal(reply.status, 202);
        next = await finish(client, (await reply.json()).runId);
        assert.equal(next.groupId, current.id);
      }
    }
    assert.deepEqual((await client.connectorTriggerHistory(binding.id)).map(({ runId }) => runId), [next.id, previous.id]);
    for (const [viewer, group, id] of [[oldViewer, old, previous.id], [newViewer, current, next.id]]) {
      const messages = await viewer.listGroupMessages(group.id);
      assert.equal(messages.filter(({ runId, authorKind }) => runId === id && authorKind === "bot").length, 1);
      assert(!messages.some(({ text }) => text.includes(`${version}-late`)));
    }
    await assert.rejects(oldViewer.listGroupMessages(current.id), { status: 404 });
    await assert.rejects(newViewer.listGroupMessages(old.id), { status: 404 });
    cases.push([previous.id, next.id]);
  }
  assert.deepEqual(modelCalls.map(([id]) => id), cases.flat());
  t.diagnostic(JSON.stringify({ previousGroup: old.id, newGroup: current.id, runs: cases }));
});

test("HX-22 London weekly schedules cross daylight saving time and honor a cancelled replacement", { timeout: 36_000 }, async (t) => {
  let now = Date.parse("2026-03-23T08:55Z");
  const calls = [];
  const { address, boot, client } = await fixture(t, {
    async execute({ runId, input, triggerSource }) {
      assert.equal(triggerSource, "schedule");
      calls.push({ runId, input, at: new Date(now).toISOString() });
      if (input === "Verify the scheduler is awake") return completed(runId, "Scheduler heartbeat.");
      const due = [
        { name: "Rivermill", date: "23 March" },
        { name: "Evergreen", date: null },
        { name: "Waterside", date: "23 March" },
      ].filter(({ date }) => date !== null).map(({ name, date }) => `- ${name} · ${date}`);
      return approvalForFile(runId, "Suppliers due.md", "# Supplier deadlines\n" + due.join("\n"));
    },
    async resume(runId, _continuation, [receipt]) {
      assert(receipt.ok);
      return completed(runId, "Supplier deadlines delivered.");
    },
  }, { clock: () => now, schedulePollMs: 20 });
  const bot = await client.createBot("Supplier deadlines", "Report only suppliers with an active deadline.",
    { enabledTools: ["save_text_artifact"] });
  const thread = await client.createConversation(bot.id);
  const scope = { botId: bot.id, conversationId: thread.id, timeZone: "Europe/London" };
  const path = `/#bot/${bot.id}/${thread.id}`;
  const initial = await client.createSchedule({ ...scope, name: "Monday supplier list", instruction: "Review supplier deadlines",
    startAtLocal: "2026-03-23T09:00", cadence: "weekly" });
  assert.equal(initial.nextRunAt, "2026-03-23T09:00:00.000Z");
  const open = await browserHarness(t, address);
  const { page: before } = await open("HX-22-first-delivery", path);
  await before.getByRole("button", { name: "Automations", exact: true }).click();
  const beforePanel = before.getByRole("dialog", { name: "Automations" });
  await beforePanel.getByText(initial.name, { exact: true }).waitFor();
  await before.keyboard.press("Escape");
  now = Date.parse(initial.nextRunAt);
  const first = await eventually(async () => (await client.scheduleHistory(initial.id)).find(({ runId }) => runId));
  const approval = await pendingAction(client, first.runId);
  await approvalCard(before).getByRole("button", { name: "Allow once" }).click();
  assert.equal((await finish(client, first.runId)).state, "succeeded");
  await before.getByText("Supplier deadlines delivered.", { exact: true }).waitFor();
  const [delivered] = await client.listArtifacts(first.runId);
  assert.equal(await (await client.downloadArtifact(delivered.id)).text(),
    "# Supplier deadlines\n- Rivermill · 23 March\n- Waterside · 23 March");
  assert.deepEqual((await Array.fromAsync(client.events(first.runId))).filter(({ type }) => type === "action.resolved")
    .map(({ actionId }) => actionId), [approval.id]);
  assert.equal((await client.listSchedules()).find(({ id }) => id === initial.id).nextRunAt, "2026-03-30T08:00:00.000Z");

  const restarted = await boot();
  const restored = new HyperbotClient(restarted, token);
  const openRestored = await browserHarness(t, restarted);
  const { page: after } = await openRestored("HX-22-after-restart", path);
  await after.getByRole("button", { name: "Automations", exact: true }).click();
  const panel = after.getByRole("dialog", { name: "Automations" });
  const initialRow = panel.getByRole("listitem").filter({ hasText: initial.name });
  await initialRow.getByRole("button", { name: "Pause", exact: true }).click();
  await initialRow.getByRole("button", { name: "Resume", exact: true }).waitFor();
  // Rescheduling uses a paused original and a one-time replacement through the public schedule API.
  const second = await restored.createSchedule({ ...scope, name: "Rescheduled supplier list", instruction: "Review supplier deadlines",
    startAtLocal: "2026-03-30T10:00", cadence: "once" });
  assert.equal(second.nextRunAt, "2026-03-30T09:00:00.000Z");
  await after.reload();
  await after.getByRole("button", { name: "Automations", exact: true }).click();
  const replacement = panel.getByRole("listitem").filter({ hasText: second.name });
  await replacement.getByRole("button", { name: "Pause", exact: true }).click();
  await replacement.getByRole("button", { name: "Resume", exact: true }).waitFor();

  const heartbeat = await restored.createSchedule({ botId: bot.id, timeZone: "UTC", name: "Scheduler heartbeat",
    instruction: "Verify the scheduler is awake", startAtLocal: "2026-03-30T09:01", cadence: "once" });
  now = Date.parse(heartbeat.nextRunAt);
  const tick = await eventually(async () => (await restored.scheduleHistory(heartbeat.id)).find(({ runId }) => runId));
  assert.equal((await finish(restored, tick.runId)).output, "Scheduler heartbeat.");
  assert.deepEqual(await restored.scheduleHistory(second.id), []);
  const history = await restored.scheduleHistory(initial.id);
  assert.deepEqual(history.map(({ scheduledAt, runId }) => [scheduledAt, runId]), [[initial.nextRunAt, first.runId]]);
  assert.deepEqual(calls, [
    { runId: first.runId, input: "Review supplier deadlines", at: initial.nextRunAt },
    { runId: tick.runId, input: "Verify the scheduler is awake", at: heartbeat.nextRunAt },
  ]);
  assert.equal((await restored.conversationMessages(thread.id)).filter(({ text }) => text === "Supplier deadlines delivered.").length, 1);
  t.diagnostic(JSON.stringify({ retained: first.id, pausedOriginal: initial.id, pausedReplacement: second.id }));
});
