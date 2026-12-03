import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "../../packages/http/dist/api.js";
import { ComposioProvider, readConnectorPolicy } from "../../packages/composio/dist/gateway.js";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply } from "./openai.mjs";
import { start, stop } from "./process.mjs";

export const githubRepositoryReader = "GITHUB_GET_A_REPOSITORY";

export async function verifyComposioAgentRun(t, { transport, userId, remoteId, authConfigId, repository }) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-composio-run-"));
  let app;
  let worker;
  let store;
  let model;
  let credentialFailure;
  try {
    const tool = githubRepositoryReader;
    const expectedName = `${repository.owner}/${repository.repo}`.toLowerCase();
    const answer = "Repository verified through the connected account.";
    const unavailable = "The repository tool is unavailable.";
    const prompts = [];
    let remoteCalls = 0;
    let incorrectScope = false;
    const observedTransport = {
      isActive: transport.isActive.bind(transport),
      loadTool: transport.loadTool.bind(transport),
      async execute(account, slug, input, signal, stillAuthorized) {
        remoteCalls++;
        incorrectScope ||= account.userId !== userId || account.remoteId !== remoteId || account.authConfigId !== authConfigId
          || account.toolkit !== "github" || slug !== tool || input.owner !== repository.owner || input.repo !== repository.repo
          || Object.keys(input).length !== 2;
        if (incorrectScope) throw new Error("Connector acceptance scope changed");
        try {
          return await transport.execute(account, slug, input, signal, stillAuthorized);
        } catch (error) {
          if (isComposioCredentialFailure(error)) credentialFailure = error;
          throw error;
        }
      },
    };
    const modelName = "composio-deterministic-model";
    model = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const participation = body.messages.some(({ content }) => typeof content === "string"
        && content.includes('"decision":"ignore|respond|intervene"'));
      const offer = body.tools?.find(({ function: definition }) => definition.name === tool);
      const result = body.messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "read-repository");
      const fullName = typeof result?.content === "string"
        ? /"full_name"\s*:\s*"([^"]+)"/.exec(result.content)?.[1]?.toLowerCase()
        : undefined;
      let content = unavailable;
      if (participation) {
        content = JSON.stringify({ decision: "ignore", effort: "quick", reason: "Explicit mention fixture" });
      } else if (result) {
        content = fullName === expectedName ? answer : "The connected account returned unexpected repository data.";
      }
      const message = offer && !result && !participation ? {
        role: "assistant", content: null,
        tool_calls: [{ id: "read-repository", type: "function", function: {
          name: tool, arguments: JSON.stringify(repository),
        } }],
      } : { role: "assistant", content };
      prompts.push({ participation, offer: offer?.function, completedCall: !!result });
      modelReply(res, body, message, { id: `composio-run-${prompts.length}`, model: modelName });
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));

    const workerToken = randomBytes(32).toString("hex");
    worker = await start(t, process.env.HYPERBOT_TEST_PYTHON || ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0",
      HYPERBOT_COMPOSIO_API_KEY: "",
      HYPERBOT_MODEL_KEY: "deterministic-local-model",
      HYPERBOT_MODEL: modelName,
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    }, "Hyperbot worker listening at ", { includeDiagnostics: false });

    const database = join(directory, "composio.sqlite");
    store = new Store(database);
    // Seed the already-authorized Composio user's stable identity in this temporary database.
    const seed = new Sqlite(database);
    try {
      seed.prepare("INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO NOTHING").run(userId, "Composio test user");
    } finally {
      seed.close();
    }

    const apiToken = randomBytes(32).toString("hex");
    const policy = readConnectorPolicy(JSON.stringify({ github: { authConfigId, tools: { [tool]: "read" } } }));
    app = createApi({ store, token: apiToken, memories: store, logger: false,
      compressor: new RecentTurns(), retriever: new KeywordMemories(),
      connector: new ComposioProvider(store, observedTransport, policy, new URL("http://127.0.0.1")),
      runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    const admin = new HyperbotClient(base, apiToken);
    const application = await admin.createApplication("Connected repository reader", ["bots", "groups", "connections"]);
    const owner = new HyperbotClient(base, await admin.issueAppCredential(application.id, userId));
    const limitedApp = await admin.createApplication("Chat without connections", ["groups"]);
    const limited = new HyperbotClient(base, await admin.issueAppCredential(limitedApp.id, userId));

    // Complete the existing link through Hyperbot’s account-verification callback.
    const state = randomBytes(32).toString("base64url");
    store.connections.saveLink(randomUUID(), state, { userId, appId: application.id }, "github", authConfigId, remoteId, Date.now() + 60_000);
    const callback = new URL("/v1/connections/callback", base);
    callback.search = new URLSearchParams({ hb_state: state, status: "success", connected_account_id: remoteId });
    const connected = await fetch(callback, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    assert.equal(connected.status, 200, "Hyperbot could not verify the configured account for the test user");
    await connected.body?.cancel();
    const accounts = await owner.listConnections();
    assert.equal(accounts.length, 1);
    const [account] = accounts;
    assert.equal(account.status, "active");
    assert.equal(account.toolkit, "github");
    assert.equal(account.remoteId, undefined, "The public API must not return the provider account ID");
    assert.deepEqual(await owner.connectorToolkits(), [{ slug: "github", tools: [tool], triggers: [] }]);

    const bot = await owner.createBot("Repository reader", "Read the granted GitHub repository when the connection is available.");
    const group = await owner.createGroup("Connector acceptance");
    await owner.addGroupMember(group.id, "bot", bot.id);
    const grant = await owner.grantConnection(account.id, { botId: bot.id, groupId: group.id, tool, fixedArguments: repository });
    assert.equal(grant.effect, "read");

    async function dispatch(client, target = group) {
      const startAt = prompts.length;
      const message = await client.postGroupMessage(target.id, {
        input: "Verify the repository using its granted connection.", mentionedBotIds: [bot.id],
      }, randomUUID());
      assert.equal(message.runs.length, 1);
      const final = await client.waitForRun(message.runs[0].id, undefined, AbortSignal.timeout(40_000));
      assert.equal(final.state, "succeeded", `Connector check failed in Hyperbot run ${final.id}`);
      assert.equal(final.groupId, target.id);
      assert.equal(final.botId, bot.id);
      const published = (await client.listGroupMessages(target.id)).filter(({ runId }) => runId === final.id);
      assert.deepEqual(published.map(({ authorId, text }) => [authorId, text]), [[bot.id, final.output]]);
      return { run: final, requests: prompts.slice(startAt).filter(({ participation }) => !participation) };
    }

    const authorized = await dispatch(owner);
    if (credentialFailure) throw credentialFailure;
    assert.equal(authorized.run.output, answer, `Connector tool result was not verified in run ${authorized.run.id}`);
    assert(!incorrectScope && remoteCalls === 1, "Expected one read through the configured account and fixed repository");
    assert.equal(authorized.requests.filter(({ offer, completedCall }) => offer && !completedCall).length, 1);
    assert.equal(authorized.requests.filter(({ completedCall }) => completedCall).length, 1);
    for (const { offer } of authorized.requests) {
      assert(offer?.parameters?.properties?.owner?.const === repository.owner, "Owner must be fixed in the model's tool schema");
      assert(offer?.parameters?.properties?.repo?.const === repository.repo, "Repository must be fixed in the model's tool schema");
    }

    const unscoped = await dispatch(limited);
    assert.equal(unscoped.run.output, unavailable, "An application without connection scope must not execute the tool");
    assert(unscoped.requests.length && unscoped.requests.every(({ offer, completedCall }) => !offer && !completedCall));

    const otherGroup = await owner.createGroup("Outside the grant scope");
    await owner.addGroupMember(otherGroup.id, "bot", bot.id);
    const other = await dispatch(owner, otherGroup);
    assert.equal(other.run.output, unavailable, "The same Bot outside the granted group must not execute the tool");
    assert(other.requests.length && other.requests.every(({ offer, completedCall }) => !offer && !completedCall));

    await owner.removeConnectionGrant(account.id, grant.id);
    assert.deepEqual(await owner.listConnectionGrants(account.id), []);
    const revoked = await dispatch(owner);
    assert.equal(revoked.run.output, unavailable, "Revoking a local grant must stop future tool calls");
    assert(revoked.requests.length && revoked.requests.every(({ offer, completedCall }) => !offer && !completedCall));
    assert.equal(remoteCalls, 1, "Unscoped and revoked runs must not reach Composio");
    assert.equal((await owner.listConnections())[0].status, "active", "The test must leave the external account connected");
  } finally {
    try {
      if (app) await app.close();
      else store?.close();
    } finally {
      if (worker) await stop(worker.child);
      if (model?.listening) {
        model.closeAllConnections();
        await new Promise((resolve) => model.close(resolve));
      }
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export function isComposioCredentialFailure(error) {
  return [401, 403].includes(error?.statusCode ?? error?.status);
}

export async function composioReadOutcome(transport, configuration, verify) {
  try {
    const toolkit = "github";
    const listed = await transport.listToolkitTools(toolkit);
    if (!listed.includes(githubRepositoryReader)) return "unsupported";
    const { userId, remoteId, authConfigId } = configuration;
    const active = await transport.isActive({ toolkit, userId, remoteId, authConfigId });
    if (!active) return "credential_blocked";
    await verify();
    return "passed";
  } catch (error) {
    return isComposioCredentialFailure(error) ? "credential_blocked" : "failed";
  }
}
