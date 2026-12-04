import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { KeywordMemories, RecentTurns } from "../packages/core/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { createApi } from "../packages/http/dist/api.js";
import { ComposioProvider, readConnectorPolicy } from "../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../packages/composio/dist/index.js";
import { Store } from "../packages/persistence/dist/store.js";
import { publicConnectorAuthConfigId } from "../packages/persistence/dist/index.js";

const read = "GITHUB_GET_A_REPOSITORY";
const write = "GITHUB_CREATE_AN_ISSUE";
const commit = "GITHUB_COMMIT_EVENT";
const secret = "test-signing-key-for-project-events";
const ownerToken = "connector-owner-token-only-for-tests";

test("Composio discovers apps and exposes linked tools with scoped approval", async (t) => {
  const store = new Store(":memory:");
  const slug = "PUBLIC_" + "LONG_OPERATION_".repeat(6) + "LOOKUP";
  let offered;
  let called = false;
  const transport = {
    async listToolkits() { return [{ slug: "public", name: "Public Tools", noAuth: true }, { slug: "custom", name: "Custom App", noAuth: false }]; },
    async resolveToolkitAuth(toolkit) { return toolkit === "public" ? publicConnectorAuthConfigId : undefined; },
    async listToolkitTools(toolkit, config) {
      assert.deepEqual([toolkit, config], ["public", publicConnectorAuthConfigId]);
      return [slug];
    },
    async loadTool(tool) {
      assert.equal(tool, slug);
      return { toolkit: "public", description: "Fixture tool", parameters: { type: "object", properties: {} } };
    },
    async execute(account, tool) {
      assert.equal(account.authConfigId, publicConnectorAuthConfigId);
      assert.equal(tool, slug);
      called = true;
      return "done";
    },
  };
  const gateway = new ComposioProvider(store, transport, new Map(), new URL("http://127.0.0.1"), undefined, undefined, true);
  const app = createApi({ store, token: ownerToken, connector: gateway, memories: store, retriever: new KeywordMemories(), compressor: new RecentTurns(),
    runtime: {
      async execute({ runId, tools }) {
        offered = tools?.find(({ name }) => name.startsWith("PUBLIC_"));
        return offered ? { protocol: 1, runId, continuation: "fixture", tools: [{ interruptId: "lookup", callId: "lookup-call",
          name: offered.name, parameters: {} }] }
          : { protocol: 1, runId, output: "No grant" };
      },
      async resume(runId) { return { protocol: 1, runId, output: "Completed" }; },
    } });
  t.after(() => app.close());
  const client = new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), ownerToken);
  assert.deepEqual((await client.connectorToolkits()).map(({ name }) => name), ["Public Tools", "Custom App"]);
  await assert.rejects(client.connectToolkit("custom"), { status: 409, code: "connector_auth_config_required" });
  const link = await client.connectToolkit("public");
  assert.equal(link.url, "");
  const state = await client.connectionLinkStatus(link.id);
  assert.equal(state.status, "active");
  assert.deepEqual(await client.listConnectionTools(state.connectionId), [slug]);
  const bot = await client.createBot("Connector Bot", "Use available tools.");
  const unrelated = await client.createBot("Unrelated Bot", "No connector.");
  await assert.rejects(client.grantConnection(state.connectionId, { botId: bot.id, tool: "PUBLIC_UNAVAILABLE" }),
    { status: 400, code: "connector_tool_or_arguments_not_allowed" });
  assert.equal((await client.grantConnection(state.connectionId, { botId: bot.id, tool: slug })).effect, "write");
  const signal = AbortSignal.timeout(5_000);
  const outside = await client.createRun(unrelated.id, "Try the lookup", randomUUID());
  assert.equal((await client.waitForRun(outside.id, undefined, signal)).output, "No grant");
  const run = await client.createRun(bot.id, "Do the lookup", randomUUID());
  let action;
  while (!(action = (await client.listActions(run.id))[0])) await sleep(25, undefined, { signal });
  assert.equal(offered.name.length, 63);
  assert.equal(action.kind, "approval");
  assert.equal(called, false);
  await client.resolveAction(action.id, { decision: "approve" });
  assert.equal((await client.waitForRun(run.id, undefined, signal)).output, "Completed");
  assert.equal(called, true);
  await client.revokeConnection(state.connectionId);
  assert.equal((await client.listConnections())[0].status, "revoked");
});

test("Composio restores the project catalog, refreshes it once, and survives a failed refresh", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-composio-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const catalogPath = join(directory, "catalog.json");
  const apiKey = "fixture-catalog-key";
  const initial = [{ slug: "gmail", name: "Gmail", no_auth: false }];
  const updated = [...initial, { slug: "github", name: "GitHub", no_auth: false }];
  function transport(key, list) {
    const result = new ComposioSdkTransport(key, { catalogPath });
    t.mock.method(result.client, "getClient", () => ({ toolkits: { list } }));
    return result;
  }

  const first = transport(apiKey, async () => ({ items: initial }));
  assert.deepEqual((await first.listToolkits()).map(({ slug }) => slug), ["gmail"]);
  assert.equal((await stat(catalogPath)).mode & 0o777, 0o600);
  assert(!((await readFile(catalogPath, "utf8")).includes(apiKey)));

  const gate = Promise.withResolvers();
  const list = t.mock.fn(async () => { await gate.promise; return { items: updated }; });
  const restarted = transport(apiKey, list);
  const beforeRefresh = await Promise.all([restarted.listToolkits(), restarted.listToolkits()]);
  assert.deepEqual(beforeRefresh.map((items) => items.map(({ slug }) => slug)), [["gmail"], ["gmail"]]);
  assert.equal(list.mock.callCount(), 1);
  gate.resolve();
  assert.deepEqual((await restarted.listToolkits({ fresh: true })).map(({ slug }) => slug), ["gmail", "github"]);

  const unavailable = transport(apiKey, async () => { throw new Error("connector unavailable"); });
  assert.deepEqual((await unavailable.listToolkits()).map(({ slug }) => slug), ["gmail", "github"]);
  await assert.rejects(unavailable.listToolkits({ fresh: true }), /connector unavailable/);
  assert.deepEqual((await unavailable.listToolkits()).map(({ slug }) => slug), ["gmail", "github"]);
  const different = transport("different-project", async () => ({ items: [{ slug: "slack", name: "Slack", no_auth: false }] }));
  assert.deepEqual((await different.listToolkits()).map(({ slug }) => slug), ["slack"]);
});

test("Composio executes through the pinned account on single-account projects", async (t) => {
  const transport = new ComposioSdkTransport("test-project-key");
  const account = { userId: "test-user", toolkit: "github", remoteId: "ca_granted" };
  const args = { owner: "octocat", repo: "Hello-World" };
  const signal = AbortSignal.timeout(5_000);
  const providerSession = {
    execute: t.mock.fn(async (_id, body) => {
      assert.deepEqual(body, { tool_slug: read, arguments: args });
      return { result_type: "completed", data: { full_name: "octocat/Hello-World" } };
    }),
    delete: t.mock.fn(async () => {}),
  };
  const create = t.mock.method(transport.client.sessions, "create", async () => ({ sessionId: "trs_test" }));
  t.mock.method(transport.client, "getClient", () => ({ toolRouter: { session: providerSession } }));

  assert.deepEqual(await transport.execute(account, read, args, signal, () => true), { full_name: "octocat/Hello-World" });
  assert.deepEqual(create.mock.calls[0].arguments[1].connectedAccounts, { github: [account.remoteId] });
  assert.equal(providerSession.execute.mock.calls[0].arguments[0], "trs_test");
  assert.equal(providerSession.delete.mock.callCount(), 1);
});

test("Composio links, fixed-account tools, approval binding, signed triggers, and revocation", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-trigger-rebinding-"));
  const database = join(directory, "hyperbot.sqlite");
  const store = new Store(database);
  const links = [];
  const operations = [];
  const disabled = [];
  let triggerCreations = 0;
  const cancelled = new Set();
  const definitionsByRun = new Map();
  const eventStarted = Promise.withResolvers();
  const releaseEvent = Promise.withResolvers();
  const writeStarted = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const sdkVerifier = new ComposioSdkTransport("test-project-key");
  let activeOnComposio = true;
  let canDisableOnComposio = true;
  let pendingTriggerDisable;
  let pendingConfirmation;
  let pendingVerification;
  const transport = {
    async link(userId, authConfigId, callbackUrl) {
      const remoteId = `ca_example_${links.length + 1}`;
      links.push({ userId, authConfigId, callbackUrl, remoteId });
      return { remoteId, url: `https://connect.example/${remoteId}` };
    },
    async isActive(account) {
      const confirmation = pendingConfirmation;
      if (confirmation?.remoteId === account.remoteId) {
        confirmation.entered.resolve();
        await confirmation.release.promise;
      }
      return activeOnComposio && links.some((item) => item.userId === account.userId && item.authConfigId === account.authConfigId
        && item.remoteId === account.remoteId && account.toolkit === "github");
    },
    async disableAccount(remoteId) {
      disabled.push(remoteId);
      if (!canDisableOnComposio) throw new Error("Fixture provider is unavailable");
    },
    async loadTool(slug) {
      return { toolkit: "github", description: slug, parameters: {
        type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } },
        required: ["owner", "repo"], additionalProperties: false,
      } };
    },
    async execute(account, tool, input, signal, stillAuthorized) {
      assert.equal(signal.aborted, false);
      assert.equal(stillAuthorized(), true);
      operations.push({ tool, remoteId: account.remoteId, userId: account.userId, input });
      if (tool === write) {
        writeStarted.resolve({ signal, stillAuthorized });
        await releaseWrite.promise;
      }
      return { handled: tool };
    },
    async createTrigger(account, slug, params, allowed) {
      assert.equal(allowed(), true);
      assert.equal(account.remoteId, "ca_example_1");
      assert.equal(slug, commit);
      assert.deepEqual(params, { owner: "acme", repo: "docs" });
      triggerCreations++;
      return "ti_repo";
    },
    async disableTrigger(remoteId) {
      disabled.push(remoteId);
      if (pendingTriggerDisable) {
        pendingTriggerDisable.started.resolve();
        await pendingTriggerDisable.release.promise;
        throw new Error("Fixture provider is unavailable");
      }
    },
    async verifyEvent(raw, headers, key, signal) {
      const pending = pendingVerification;
      if (pending?.id === headers["webhook-id"]) {
        pending.started.resolve(signal);
        await pending.release.promise;
      }
      const verified = await sdkVerifier.verifyEvent(raw, headers, key);
      if (headers["webhook-id"] === "msg_execution") raw.fill(0);
      return verified;
    },
  };

  const connector = new ComposioProvider(store, transport, readConnectorPolicy(JSON.stringify({
    github: { authConfigId: "ac_github", tools: { [read]: "read", [write]: "write" }, triggers: [commit] },
  })), new URL("https://hyperbot.example"), secret);
  const runtime = {
    async execute(request) {
      definitionsByRun.set(request.runId, (request.tools ?? []).map(({ name }) => name));
      if (request.input.includes("Hold this accepted event")) {
        eventStarted.resolve(request.runId);
        await releaseEvent.promise;
      }
      const slug = request.input.startsWith("read") ? read : request.input.startsWith("write") ? write : undefined;
      if (!slug || !request.tools?.some(({ name }) => name === slug)) {
        return { protocol: 1, runId: request.runId, output: "tool not exposed" };
      }
      return { protocol: 1, runId: request.runId, continuation: "fixture", tools: [{
        interruptId: "tool-interruption", callId: "call_once", name: slug,
        parameters: { owner: "acme", repo: request.input === "read wrong target" ? "private" : "docs" },
      }] };
    },
    async resume(id, _continuation, replies) {
      return { protocol: 1, runId: id, output: replies[0].ok ? "tool completed" : replies[0].content };
    },
    async cancel(runId) { cancelled.add(runId); },
  };
  const app = createApi({ store, token: ownerToken, memories: store, runtime, connector,
    compressor: new RecentTurns(), retriever: new KeywordMemories() });
  t.after(async () => {
    pendingConfirmation?.release.resolve();
    pendingVerification?.release.resolve();
    releaseEvent.resolve();
    releaseWrite.resolve();
    try { await app.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(base, ownerToken);
  const bob = await owner.createUser("Bob");
  const scoped = await owner.createApplication("Group connector viewer", ["groups", "connections"]);
  const observer = new HyperbotClient(base, await owner.issueAppCredential(scoped.id, bob.id));
  const unscoped = await owner.createApplication("Chat only", ["groups"]);
  const chat = new HyperbotClient(base, await owner.issueAppCredential(unscoped.id, bob.id));
  await assert.rejects(chat.connectorToolkits(), { status: 403 });
  assert.deepEqual(await owner.connectorToolkits(), [{ slug: "github", tools: [read, write], triggers: [commit] }]);

  function callback(index, remoteId = links[index].remoteId, state = undefined) {
    const url = new URL(links[index].callbackUrl);
    assert.equal(url.origin, "https://hyperbot.example");
    url.searchParams.set("connected_account_id", remoteId);
    url.searchParams.set("status", "success");
    if (state !== undefined) url.searchParams.set("hb_state", state);
    return fetch(new URL(url.pathname + url.search, base));
  }

  const link = await owner.connectToolkit("github");
  assert.equal(link.url, "https://connect.example/ca_example_1");
  assert.deepEqual(await owner.connectionLinkStatus(link.id), { status: "pending" });
  await assert.rejects(observer.connectionLinkStatus(link.id), { status: 404 });
  const alternateOwner = new HyperbotClient(base, await owner.issueAppCredential(scoped.id, (await owner.currentUser()).id));
  await assert.rejects(alternateOwner.connectionLinkStatus(link.id), { status: 404 });
  assert.equal((await callback(0, "ca_wrong")).status, 400);
  assert.equal((await callback(0, links[0].remoteId, "invalid-state")).status, 400);
  activeOnComposio = false;
  assert.equal((await callback(0)).status, 409);
  activeOnComposio = true;
  const confirmed = await Promise.all([callback(0), callback(0)]);
  assert.deepEqual(confirmed.map(({ status }) => status), [200, 200]);
  const accounts = await owner.listConnections();
  assert.equal(accounts.length, 1);
  const [first] = accounts;
  assert.equal(first.status, "active");
  assert.deepEqual(await owner.connectionLinkStatus(link.id), { status: "active", connectionId: first.id });
  assert.equal(first.remoteId, undefined);
  assert.deepEqual(await observer.listConnections(), []);
  await assert.rejects(observer.revokeConnection(first.id), { status: 404 });
  const secondLink = await owner.connectToolkit("github");
  assert.deepEqual(await owner.connectionLinkStatus(secondLink.id), { status: "pending" });
  assert.equal((await callback(1)).status, 200);
  const [, second] = await owner.listConnections();
  assert.notEqual(second.id, first.id);
  assert.deepEqual(await owner.connectionLinkStatus(secondLink.id), { status: "active", connectionId: second.id });

  const bot = await owner.createBot("Repo Bot", "Review repository updates");
  const group = await owner.createGroup("Repository");
  await owner.addGroupMember(group.id, "bot", bot.id);
  await owner.addGroupMember(group.id, "user", bob.id);
  const fixedArguments = { owner: "acme", repo: "docs" };
  for (const tool of [read, write]) await owner.grantConnection(first.id, { tool, botId: bot.id, groupId: group.id, fixedArguments });
  const blocked = await owner.createRun(bot.id, "read private", randomUUID());
  assert.equal((await owner.waitForRun(blocked.id)).output, "tool not exposed");
  const shared = await observer.postGroupMessage(group.id, { input: "read", mentionedBotIds: [bot.id] }, randomUUID());
  assert.equal((await observer.waitForRun(shared.runs[0].id)).output, "tool completed");
  assert.deepEqual(definitionsByRun.get(shared.runs[0].id), ["search_bot_memory", read]);
  assert.deepEqual(operations, [{ tool: read, remoteId: links[0].remoteId, userId: "local-owner", input: fixedArguments }]);

  const wrong = await owner.postGroupMessage(group.id, { input: "read wrong target", mentionedBotIds: [bot.id] }, randomUUID());
  assert.match((await owner.waitForRun(wrong.runs[0].id)).output, /unavailable|invalid/);
  assert.equal(operations.length, 1);
  const issue = await owner.postGroupMessage(group.id, { input: "write", mentionedBotIds: [bot.id] }, randomUUID());
  const runId = issue.runs[0].id;
  const wait = AbortSignal.timeout(6_000);
  let pending;
  while (!pending) {
    [pending] = await owner.listActions(runId);
    if (!pending) await sleep(40, undefined, { signal: wait });
  }
  assert.deepEqual(pending.parameters, fixedArguments);
  assert.equal(pending.connectionId, first.id);
  assert.equal(operations.length, 1);
  const obsolete = (await owner.listConnectionGrants(first.id)).find(({ tool }) => tool === write);
  await owner.removeConnectionGrant(first.id, obsolete.id);
  await owner.grantConnection(second.id, { tool: write, botId: bot.id, groupId: group.id, fixedArguments });
  await assert.rejects(owner.resolveAction(pending.id, { decision: "approve" }), { status: 409 });
  assert.deepEqual(await owner.listActions(runId), []);
  const revokedGrant = await owner.waitForRun(runId, undefined, wait);
  assert.deepEqual([revokedGrant.state, revokedGrant.error], ["failed", "execution_authorization_revoked"]);
  assert.equal(operations.length, 1);

  const triggerSpec = {
    connectionId: first.id, trigger: commit, triggerConfig: fixedArguments, name: "Commit", botId: bot.id, groupId: group.id,
    instruction: "Review the event", payloadFields: ["message"],
  };
  const triggerKey = "create-commit-subscription";
  const rule = await owner.createAutomation("composio", triggerSpec, triggerKey);
  assert.deepEqual(await owner.createConnectorTrigger({ ...triggerSpec, triggerConfig: { repo: "docs", owner: "acme" } }, triggerKey), rule);
  await assert.rejects(owner.createConnectorTrigger({ ...triggerSpec, name: "Other subscription" }, triggerKey),
    { status: 409, code: "idempotency_conflict" });
  assert.equal(triggerCreations, 1);
  assert.equal(rule.enabled, true);
  assert.equal(rule.remoteId, undefined);
  function event(eventId, metadata = {}, data = { message: "Release", secret: "outside field policy" }, invalid = false, signal) {
    const body = JSON.stringify({
      id: eventId, type: "composio.trigger.message",
      metadata: { log_id: "log_test", trigger_slug: commit, trigger_id: "ti_repo", connected_account_id: links[0].remoteId,
        auth_config_id: "ac_github", user_id: "local-owner", ...metadata },
      data, timestamp: new Date().toISOString(),
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret).update(`${eventId}.${timestamp}.${body}`).digest("base64");
    return fetch(new URL("/v1/hooks/composio", base), { method: "POST", signal, headers: {
      "content-type": "application/json", "webhook-id": eventId, "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}${invalid ? "x" : ""}`, "x-composio-webhook-version": "V3",
    }, body });
  }
  assert.equal((await event("msg_invalid", {}, undefined, true)).status, 401);
  assert.equal((await event("msg_wrong_account", { connected_account_id: links[1].remoteId })).status, 204);
  assert.deepEqual(await owner.connectorTriggerHistory(rule.id), []);
  const signedEvent = JSON.stringify({
    id: "msg_execution", type: "composio.trigger.message",
    metadata: { log_id: "log_test", trigger_slug: commit, trigger_id: "ti_repo", connected_account_id: links[0].remoteId,
      auth_config_id: "ac_github", user_id: "local-owner" },
    data: { message: "Ship", secret: "not sent", detail: "x".repeat(13_000) }, timestamp: "2026-11-28T00:00:00Z",
  });
  async function deliver(body = signedEvent, eventId = "msg_execution") {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret).update(`${eventId}.${timestamp}.${body}`).digest("base64");
    return fetch(new URL("/v1/hooks/composio", base), { method: "POST", headers: {
      "content-type": "application/json", "webhook-id": eventId, "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`, "x-composio-webhook-version": "V3",
    }, body });
  }
  const simultaneous = await Promise.all([deliver(), deliver()]);
  assert.deepEqual(simultaneous.map(({ status }) => status).sort(), [200, 202]);
  const [accepted, replayed] = [202, 200].map((status) => simultaneous.find((response) => response.status === status));
  const [receipt, duplicate] = await Promise.all([accepted.json(), replayed.json()]);
  assert.deepEqual(duplicate, { runId: receipt.runId, duplicate: true });
  assert.equal((await deliver(signedEvent.replace('"Ship"', '"Sail"'))).status, 409);
  const abandoned = { id: "msg_abandoned", started: Promise.withResolvers(), release: Promise.withResolvers() };
  pendingVerification = abandoned;
  const clientAbort = new AbortController();
  const abortedRequest = assert.rejects(event(abandoned.id, {}, undefined, false, clientAbort.signal), { name: "AbortError" });
  try {
    const verifierSignal = await abandoned.started.promise;
    assert(verifierSignal instanceof AbortSignal);
    const observedAbort = new Promise((resolve) => verifierSignal.addEventListener("abort", resolve, { once: true }));
    clientAbort.abort();
    await abortedRequest;
    await observedAbort;
  } finally {
    abandoned.release.resolve();
  }
  assert(!(await owner.connectorTriggerHistory(rule.id)).some(({ eventId }) => eventId === abandoned.id));
  const run = await owner.waitForRun(receipt.runId, undefined, AbortSignal.timeout(5_000));
  const [entry] = await owner.connectorTriggerHistory(rule.id);
  assert.deepEqual((await owner.listConnectorTriggers({ includeLatest: true }))[0].latestResult,
    { at: entry.acceptedAt, runId: run.id, runState: "succeeded", replyDeliveryStatus: "published" });
  await assert.rejects(observer.listConnectorTriggers({ includeLatest: true }), { status: 403, code: "scope_required" });
  assert.deepEqual([entry.eventId, entry.runId, entry.runState, entry.replyDeliveryStatus],
    ["msg_execution", run.id, "succeeded", "published"]);
  assert.deepEqual(JSON.parse(run.input), { instruction: "Review the event", webhook_data: { message: "Ship" } });
  assert.deepEqual([run.triggerSource, run.triggerName], ["composio", "Commit"]);
  assert.equal((await owner.listGroupMessages(group.id)).filter(({ source }) => source === "composio").length, 1);

  const conversation = await owner.createConversation(bot.id);
  const privateSpec = {
    connectionId: first.id, trigger: commit, triggerConfig: fixedArguments, name: "Private commits", botId: bot.id,
    conversationId: conversation.id, instruction: "Review the private event", payloadFields: ["message", "detail"],
  };
  const beforeRebind = { id: "msg_before_rebind", started: Promise.withResolvers(), release: Promise.withResolvers() };
  pendingVerification = beforeRebind;
  const obsoleteDelivery = event(beforeRebind.id);
  await beforeRebind.started.promise;
  const disabling = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  pendingTriggerDisable = disabling;
  const stoppedWithError = assert.rejects(owner.disableConnectorTrigger(rule.id),
    { status: 502, code: "connector_trigger_disabled_locally" });
  try {
    await disabling.started.promise;
    assert.equal((await owner.listConnectorTriggers())[0].enabled, false);
    assert.equal((await owner.listConnectorTriggers())[0].remoteDisable, "pending");
    assert.equal((await event("msg_after_disable")).status, 204);
    await assert.rejects(owner.createAutomation("composio", privateSpec), { status: 409, code: "connector_trigger_change_in_progress" });
  } finally { disabling.release.resolve(); }
  await stoppedWithError;
  pendingTriggerDisable = undefined;
  await owner.disableConnectorTrigger(rule.id);
  await owner.disableConnectorTrigger(rule.id);
  assert.equal((await owner.listConnectorTriggers())[0].remoteDisable, "confirmed");
  assert.deepEqual(await owner.createConnectorTrigger(triggerSpec, triggerKey), { ...rule, enabled: false, remoteDisable: "confirmed" });
  const privateRule = await owner.createConnectorTrigger(privateSpec);
  assert.equal(privateRule.remoteDisable, undefined);
  assert.deepEqual([privateRule.id, privateRule.conversationId, privateRule.groupId], [rule.id, conversation.id, null]);
  await assert.rejects(owner.createConnectorTrigger(triggerSpec, triggerKey), { status: 409, code: "connector_trigger_creation_superseded" });
  assert.equal(triggerCreations, 2);
  beforeRebind.release.resolve();
  assert.equal((await obsoleteDelivery).status, 204);
  assert(!(await owner.connectorTriggerHistory(privateRule.id)).some(({ eventId }) => eventId === beforeRebind.id));
  const delayedId = "msg_created_before_rebind";
  const delayed = JSON.stringify({ ...JSON.parse(signedEvent), id: delayedId, data: { message: "Old group-only event" } });
  assert.equal((await deliver(delayed, delayedId)).status, 204);
  const reopened = new Store(database);
  try {
    assert.equal(reopened.fireConnectorEvent(privateRule.id, { triggerId: "ti_repo", triggerSlug: commit,
      accountId: links[0].remoteId, userId: "local-owner", authConfigId: "ac_github",
      occurredAt: Date.parse(JSON.parse(delayed).timestamp), payload: JSON.parse(delayed).data,
    }, delayedId, "fixture-digest"), "unavailable");
  } finally { reopened.close(); }
  assert(!(await owner.connectorTriggerHistory(privateRule.id)).some(({ eventId }) => eventId === delayedId));
  const privateDelivery = await event("msg_private", {}, { message: "Private release", conversationId: group.id });
  assert.equal(privateDelivery.status, 202);
  const privateRun = await owner.waitForRun((await privateDelivery.json()).runId, undefined, AbortSignal.timeout(5_000));
  assert.deepEqual([privateRun.conversationId, privateRun.groupId, privateRun.triggerSource, privateRun.triggerName],
    [conversation.id, null, "composio", "Private commits"]);
  assert.deepEqual((await owner.listRuns(conversation.id)).map(({ id }) => id), [privateRun.id]);
  assert.deepEqual((await owner.connectorTriggerHistory(rule.id)).map(({ runId }) => runId), [privateRun.id, run.id]);
  const privateApp = await owner.createApplication("Private automation history", ["bots", "connections"]);
  const privateReader = new HyperbotClient(base, await owner.issueAppCredential(privateApp.id, (await owner.currentUser()).id));
  assert.deepEqual((await privateReader.connectorTriggerHistory(rule.id)).map(({ runId }) => runId), [privateRun.id]);
  assert.equal((await privateReader.listConnectorTriggers({ includeLatest: true }))[0].latestResult.runId, privateRun.id);
  assert.equal((await owner.listGroupMessages(group.id)).filter(({ source }) => source === "composio").length, 1);
  const acceptedReplay = await deliver();
  assert.equal(acceptedReplay.status, 200);
  assert.deepEqual(await acceptedReplay.json(), { runId: run.id, duplicate: true });
  assert.equal((await deliver(signedEvent.replace('"Ship"', '"Changed"'))).status, 409);
  assert.equal((await event("msg_oversized_mapping", {}, { message: "New event", detail: "y".repeat(13_000) })).status, 422);
  assert.deepEqual((await owner.listRuns(conversation.id)).map(({ id }) => id), [privateRun.id]);

  const inFlight = await event("msg_in_flight", {}, { message: "Hold this accepted event" });
  assert.equal(inFlight.status, 202);
  const { runId: activeId } = await inFlight.json();
  assert.equal(await eventStarted.promise, activeId);
  const waiting = await event("msg_queued", {}, { message: "Queued event" });
  assert.equal(waiting.status, 202);
  const { runId: queuedId } = await waiting.json();
  assert.equal((await owner.getRun(queuedId)).state, "queued");
  canDisableOnComposio = false;
  await assert.rejects(owner.revokeConnection(first.id), { status: 502, code: "connection_revoked_locally" });
  assert.deepEqual(await owner.connectionLinkStatus(link.id), { status: "revoked", connectionId: first.id });
  canDisableOnComposio = true;
  for (const id of [activeId, queuedId]) {
    const stopped = await owner.getRun(id);
    assert.deepEqual([stopped.state, stopped.error, stopped.output], ["failed", "execution_authorization_revoked", null]);
  }
  assert(cancelled.has(activeId));
  assert(!definitionsByRun.has(queuedId));
  releaseEvent.resolve();
  assert.equal((await owner.listConnections())[0].status, "revoked");
  assert.equal((await owner.listConnections())[0].remoteRevocation, "pending");
  assert.equal((await callback(0)).status, 400);
  assert.equal((await event("msg_after_revocation")).status, 204);
  await owner.disableConnectorTrigger(privateRule.id);
  assert.deepEqual(disabled, ["ti_repo", "ti_repo", links[0].remoteId, "ti_repo"]);
  await assert.rejects(observer.revokeConnection(first.id), { status: 404 });
  await Promise.all([owner.revokeConnection(first.id), owner.revokeConnection(first.id)]);
  assert.equal((await owner.listConnections())[0].remoteRevocation, "confirmed");
  await owner.revokeConnection(first.id);
  assert.equal(disabled.filter((id) => id === links[0].remoteId).length, 2);
  const secondJob = await owner.postGroupMessage(group.id, { input: "write before revocation", mentionedBotIds: [bot.id] }, randomUUID());
  const writing = secondJob.runs[0].id;
  let confirmation;
  const deliveryDeadline = AbortSignal.timeout(5_000);
  while (!confirmation) {
    [confirmation] = await owner.listActions(writing);
    if (!confirmation) await sleep(30, undefined, { signal: deliveryDeadline });
  }
  await owner.resolveAction(confirmation.id, { decision: "approve" });
  const submitted = await writeStarted.promise;
  await owner.revokeConnection(second.id);
  assert.equal(submitted.signal.aborted, true);
  assert.equal(submitted.stillAuthorized(), false);
  assert.deepEqual((await owner.runSummary(writing)).failureStage, "tool");
  assert(store.tools.hasUnknownCalls(writing));
  releaseWrite.resolve();
  const stoppedWrite = await owner.getRun(writing);
  assert.deepEqual([stoppedWrite.state, stoppedWrite.error, stoppedWrite.output], ["interrupted", "tool_outcome_unknown", null]);
  assert.equal(operations.filter(({ tool }) => tool === write).length, 1);

  const callbackApp = await owner.createApplication("OAuth app", ["connections"]);
  const exchange = await owner.createAppCredential(callbackApp.id, (await owner.currentUser()).id);
  await new HyperbotClient(base, exchange.token).connectToolkit("github");
  function holdConfirmation(index) {
    pendingConfirmation = { remoteId: links[index].remoteId, entered: Promise.withResolvers(), release: Promise.withResolvers() };
    return pendingConfirmation;
  }
  const revoked = holdConfirmation(2);
  const callbackWithRevocation = callback(2);
  await revoked.entered.promise;
  try { await owner.revokeAppCredential(callbackApp.id, exchange.credential.id); }
  finally { revoked.release.resolve(); }
  assert.equal((await callbackWithRevocation).status, 409);
  assert.equal((await callback(2)).status, 400);

  const expiringLink = await owner.connectToolkit("github");
  const expiring = holdConfirmation(3);
  const expiredCallback = callback(3);
  await expiring.entered.promise;
  const mockedTime = t.mock.method(Date, "now", () => Date.parse(expiringLink.expiresAt) + 1);
  try {
    expiring.release.resolve();
    assert.equal((await expiredCallback).status, 409);
    assert.equal((await callback(3)).status, 400);
  } finally { mockedTime.mock.restore(); }
  assert.equal((await owner.listConnections()).length, 2);
});

test("Composio subscription creation receipts survive an uncertain response and a server restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-trigger-creation-"));
  const database = join(directory, "base.sqlite");
  const token = "trigger-creation-owner-token";
  let app;
  t.after(async () => { try { await app?.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  const seed = new Store(database);
  const principal = seed.access.admin();
  const bot = seed.createBot("Reporter", "Review a commit.");
  seed.connections.saveLink(randomUUID(), "creation-recovery", principal, "github", "ac_fixture", "ca_fixture", Date.now() + 60_000);
  assert(seed.connections.activateLink(seed.connections.link("creation-recovery")));
  const [account] = seed.connections.list(principal.userId);
  seed.close();

  const spec = { connectionId: account.id, botId: bot.id, trigger: commit, triggerConfig: { owner: "acme", repo: "docs" },
    name: "Commit report", instruction: "Review the commit." };
  const key = "commit-report-subscription";
  const native = new ComposioSdkTransport("fixture-project-key");
  t.mock.method(native.client.triggers, "getType", async () => ({ config: { type: "object" } }));
  t.mock.method(native.client.triggers, "disable", async () => {});
  const remote = new Map();
  const upsert = t.mock.method(native.client.triggers, "create", async (user, trigger, body) => {
    assert.deepEqual([user, trigger, body.connectedAccountId, body.triggerConfig.owner], [principal.userId, commit, "ca_fixture", "acme"]);
    const configKey = JSON.stringify(body);
    if (remote.has(configKey)) return { triggerId: remote.get(configKey) };
    remote.set(configKey, `ti_recovered_${remote.size}`);
    throw new Error("Fixture lost the provider response after accepting the upsert");
  });
  const customCreate = t.mock.fn(async () => assert.fail("A replacement transport cannot replay the uncertain upsert"));
  const policy = readConnectorPolicy(JSON.stringify({ github: { authConfigId: "ac_fixture", tools: {}, triggers: [commit] } }));
  async function open(transport) {
    const store = new Store(database);
    const connector = new ComposioProvider(store, transport, policy, new URL("http://127.0.0.1"), secret);
    app = createApi({ store, token, connector, memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
      runtime: { execute: async () => assert.fail("No event was delivered") } });
    return new HyperbotClient(await app.listen({ port: 0, host: "127.0.0.1" }), token);
  }
  let client = await open(native);
  await assert.rejects(client.createConnectorTrigger(spec, key), { status: 502, code: "connector_trigger_unavailable" });
  assert.deepEqual(await client.listConnectorTriggers(), []);
  await app.close();
  client = await open({ createTrigger: customCreate });
  await assert.rejects(client.createConnectorTrigger(spec, key), { status: 409, code: "connector_trigger_creation_outcome_unknown" });
  assert.equal(customCreate.mock.callCount(), 0);
  await app.close();
  client = await open(native);
  await assert.rejects(client.createConnectorTrigger({ ...spec, triggerConfig: { owner: "acme", repo: "other" } }, key),
    { status: 409, code: "idempotency_conflict" });
  const rule = await client.createAutomation("composio", spec, key);
  assert.equal(remote.size, 1);
  assert.equal((await client.listConnectorTriggers())[0].id, rule.id);
  await app.close();
  client = await open(native);
  assert.deepEqual(await client.createConnectorTrigger(spec, key), rule);
  assert.equal(upsert.mock.callCount(), 2);

  const second = { ...spec, triggerConfig: { ...spec.triggerConfig, repo: "other" } };
  await assert.rejects(client.createConnectorTrigger(second, "lost-other-report"), { status: 502 });
  const replacement = await client.createConnectorTrigger(second, "replace-other-report");
  await client.disableConnectorTrigger(replacement.id);
  await assert.rejects(client.createConnectorTrigger(second, "lost-other-report"),
    { status: 409, code: "connector_trigger_creation_superseded" });
  assert.equal(upsert.mock.callCount(), 4);
});

test("legacy connection and trigger revocations stay pending until remote receipts survive restart", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-revocation-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "hyperbot.sqlite");
  const owner = { userId: "local-owner", appId: null };
  let store = new Store(path);
  const link = randomUUID();
  let accountId, triggerId;
  try {
    store.connections.saveLink(link, "pending-revocation-fixture", owner, "github", "ac_fixture", "ca_fixture", Date.now() + 60_000);
    assert(store.connections.activateLink(store.connections.link("pending-revocation-fixture")));
    accountId = store.connections.list(owner.userId)[0].id;
    const bot = store.createBot("Automation Bot", "Read the fixture");
    const rule = store.connectorTriggers.save({
      name: "Fixture subscription", botId: bot.id, connectionId: accountId, trigger: commit,
      triggerConfig: {}, instruction: "Read the event", payloadFields: [],
    }, owner, "ti_fixture");
    triggerId = rule.id;
    store.connectorTriggers.disable(triggerId);
    store.revokeConnection(accountId);
  } finally { store.close(); }

  const legacy = new DatabaseSync(path);
  try {
    legacy.exec("DROP TABLE connector_revocation_receipts; DROP TABLE connector_trigger_disable_receipts; PRAGMA user_version = 39;");
  }
  finally { legacy.close(); }

  store = new Store(path);
  try {
    assert.equal(store.connections.list(owner.userId)[0].remoteRevocation, "pending");
    assert.equal(store.connectorTriggers.get(triggerId).remoteDisable, "pending");
    store.connections.confirmRemoteRevocation(accountId);
    store.connectorTriggers.confirmRemoteDisable(triggerId);
  } finally { store.close(); }

  store = new Store(path);
  try {
    assert.equal(store.connections.list(owner.userId)[0].remoteRevocation, "confirmed");
    assert.equal(store.connectorTriggers.get(triggerId).remoteDisable, "confirmed");
  }
  finally { store.close(); }
});
