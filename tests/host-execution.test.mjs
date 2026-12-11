import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { toolSchemaDigest, toolServices } from "../packages/core/dist/index.js";
import { trustedHostExecutionPlugin } from "../packages/execution/dist/index.js";
import { createApi } from "../packages/http/dist/index.js";
import { localOwnerId } from "../packages/persistence/dist/access.js";
import { Store } from "../packages/persistence/dist/store.js";
import { activateHyperbotProfile, openHyperbot } from "../packages/platform/dist/index.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { modelReply, startModelStream } from "./support/openai.mjs";
import { start, stop } from "./support/process.mjs";

test("HTTP and embedded hosts share an idempotent execution with versioned context and scoped recovery", { timeout: 40_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "hyperbot-host-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const database = join(folder, "state.sqlite");
  const store = new Store(database);
  const hostApp = store.access.createApplication("Research host", ["bots"]);
  const otherApp = store.access.createApplication("Another app", ["bots"]);
  const service = store.access.createServicePrincipal("Research service", localOwnerId);
  const hostToken = store.access.issueCredential(hostApp.id, service.id).token;
  const operatorToken = store.access.issueCredential(hostApp.id, localOwnerId).token;
  const otherToken = store.access.issueCredential(otherApp.id, service.id).token;
  const bot = store.createBot("Research executor", "Use the granted tool for a complete answer.", service.id);
  store.addMemory(bot.id, "Private Bot context must stay separate.");
  store.setMemoryCapture(bot.id, true);
  store.close();

  const calls = [];
  const catalogCalls = [];
  const catalogName = "research_publish_final";
  const catalogRef = { id: "research-tools", version: "1" };
  const submittedRef = { id: "submitted-research-tools", version: "1" };
  const submittedSchema = { type: "object", properties: { value: { type: "string" } },
    required: ["value"], additionalProperties: false };
  const finalSchema = { type: "object", properties: { document: { type: "string" } },
    required: ["document"], additionalProperties: false };
  const largeSchema = { type: "object", properties: {}, $comment: "deferred-schema-sentinel ".repeat(600) };
  const parentsArrived = Promise.withResolvers();
  const childModelsArrived = Promise.withResolvers();
  const releaseChildren = Promise.withResolvers();
  const retryModelReached = Promise.withResolvers();
  const releaseEmbeddedModel = Promise.withResolvers();
  let retryModelCalls = 0;
  const childModels = new Set();
  const parentModels = new Set();
  const routeKey = randomUUID();
  const secondRouteKey = randomUUID();
  const gatewayKey = randomUUID();
  const executionModels = new Map([
    ["/gateway/scoped-one/v1/chat/completions", "gateway-model/a"],
    ["/gateway/scoped-two/v1/chat/completions", "gateway-model/b"],
    ["/gateway/long-history/v1/chat/completions", "gateway-model/a"],
    ["/gateway/native-memory-capture/v1/chat/completions", "gateway-model/a"],
  ]);
  const gatewayCalls = [];
  const routeCredentials = new Map([
    ["/host-model/v1/chat/completions", routeKey],
    ["/other-model/v1/chat/completions", secondRouteKey],
    ...Array.from(executionModels.keys(), (path) => [path, gatewayKey]),
  ]);
  const model = createServer(async (request, response) => {
    const apiKey = routeCredentials.get(request.url);
    if (!apiKey || request.headers.authorization !== `Bearer ${apiKey}`) {
      request.resume();
      response.writeHead(401).end();
      return;
    }
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    if (executionModels.has(request.url)) {
      const compacting = body.messages.some(({ role, content }) => role === "system"
        && typeof content === "string" && content.includes("Respond with TEXT ONLY"));
      gatewayCalls.push({ path: request.url, model: body.model, compacting,
        prompt: body.messages.map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)).join("\n") });
      modelReply(response, body, { role: "assistant", content: compacting
        ? "The authorized research history records ORBIT-771 as the verified result."
        : `Gateway handled ${body.model}.` },
        { id: randomUUID(), model: body.model });
      return;
    }
    calls.push(body);
    if (body.messages.some(({ role, content }) => role === "user" && typeof content === "string"
      && content.includes("Finalize when host budget ends."))) {
      if (!body.tools?.length) {
        assert(body.messages.some(({ content }) => typeof content === "string" && content.includes("tool iteration limit has been reached")));
        modelReply(response, body, { role: "assistant", content: "Finalized within host budget." }, { id: randomUUID(), model: "fixture" });
        return;
      }
      const turn = body.messages.filter(({ role }) => role === "assistant").length + 1;
      modelReply(response, body, { role: "assistant", content: null, tool_calls: [{
        id: `budget-call-${turn}`, type: "function", function: { name: "concurrent_host_tool", arguments: `{"value":"t${turn}"}` },
      }] }, { id: randomUUID(), model: "fixture" });
      return;
    }
    const result = body.messages.findLast(({ role }) => role === "tool");
    const user = body.messages.findLast(({ role, content }) =>
      role === "user" && typeof content === "string" && content.startsWith("{"))?.content
      ?? body.messages.findLast(({ role }) => role === "user").content;
    const input = user.startsWith("{") ? JSON.parse(user).current_request : user;
    if (input === "Run two concurrent host tools." || input === "Run two serial host tools.") {
      const toolName = input === "Run two concurrent host tools." ? "concurrent_host_tool" : "serial_host_tool";
      const prefix = input === "Run two concurrent host tools." ? "concurrent" : "serial";
      if (!result) {
        modelReply(response, body, { role: "assistant", content: null, tool_calls: [
          { id: `${prefix}-1`, type: "function", function: { name: toolName, arguments: '{"value":"alpha"}' } },
          { id: `${prefix}-2`, type: "function", function: { name: toolName, arguments: '{"value":"beta"}' } },
        ] }, { id: randomUUID(), model: "fixture" });
        return;
      }
      const toolMessages = body.messages.filter(({ role }) => role === "tool").slice(-2);
      modelReply(response, body, { role: "assistant", content: toolMessages.map(({ content }) => content).join(" | ") },
        { id: randomUUID(), model: "fixture" });
      return;
    }
    if (input === "Call the host-owned tool.") {
      assert(body.messages.some(({ role, content }) => role === "system" && content.includes("End of the protected instructions.")));
      if (!body.tools?.length && result && result.tool_call_id !== "submitted-search") {
        modelReply(response, body, { role: "assistant", content: result.content }, { id: randomUUID(), model: "fixture" });
        return;
      }
      const tools = body.tools.map(({ function: tool }) => tool);
      assert.equal(tools.filter(({ name }) => name.startsWith("host_eager_")).length, 40);
      const deferred = tools.find(({ name }) => name === "submitted_deferred");
      if (!result) {
        assert.equal(deferred, undefined);
        assert(tools.some(({ name }) => name === "tool_search"));
        modelReply(response, body, { role: "assistant", content: null, tool_calls: [{
          id: "submitted-search", type: "function", function: { name: "tool_search",
            arguments: '{"query":"select:submitted_deferred,submitted_missing","limit":5}' },
        }] }, { id: randomUUID(), model: "fixture" });
        return;
      }
      assert.deepEqual(deferred?.parameters, submittedSchema);
      assert(!tools.some(({ name }) => name === "submitted_unused"));
      const reply = result.tool_call_id === "submitted-search" ? {
        role: "assistant", content: null, tool_calls: [{ id: "host-owned-call", type: "function",
          function: { name: "submitted_deferred", arguments: '{"value":"private argument"}' } }],
      } : { role: "assistant", content: result.content };
      modelReply(response, body, reply, { id: randomUUID(), model: "fixture" });
      return;
    }
    if (input === "Retry a read-only task.") {
      if (++retryModelCalls === 1) {
        retryModelReached.resolve();
        return;
      }
      modelReply(response, body, { role: "assistant", content: "Recovered with the same task input." }, { id: randomUUID(), model: "fixture" });
      return;
    }
    if (input === "Observe an embedded execution.") {
      await releaseEmbeddedModel.promise;
      const fixture = { id: randomUUID(), model: "fixture" };
      const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
      if (body.stream) {
        const stream = startModelStream(response, fixture);
        stream.write({ content: "Observed in process." });
        stream.finish("stop", usage);
      } else {
        modelReply(response, body, { role: "assistant", content: "Observed in process." }, { ...fixture, usage });
      }
      return;
    }
    if (input.startsWith("catalog publish")) {
      catalogCalls.push(body);
      const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ] });
      const reply = !result ? call("catalog-search", "tool_search", { query: catalogName, limit: 1 })
        : result.tool_call_id === "catalog-search" ? call("catalog-write", catalogName,
          input.endsWith("invalid") ? { wrong: "draft" } : { document: "draft" })
        : { role: "assistant", content: result.content };
      modelReply(response, body, reply, { id: randomUUID(), model: "fixture" });
      return;
    }
    if (input.startsWith("child-output:")) {
      childModels.add(input);
      if (childModels.size === 2) childModelsArrived.resolve();
      await releaseChildren.promise;
      modelReply(response, body, { role: "assistant", content: input }, { id: randomUUID(), model: "fixture" });
      return;
    }
    if (input.startsWith("parent:") && !result) {
      parentModels.add(input);
      if (parentModels.size === 2) parentsArrived.resolve();
      await parentsArrived.promise;
    }
    const toolName = input.startsWith("parent:") ? "host_child" : input.startsWith("external approval")
      ? "host_approve" : input.startsWith("background job") ? "host_job" : "host_research";
    const answer = result ? { role: "assistant", content: toolName === "host_research" ? "Research receipt accepted." : result.content } : {
      role: "assistant", content: null, tool_calls: [{
        id: "host-tool-1", type: "function", function: { name: toolName,
          arguments: toolName === "host_research" ? '{"document":"draft"}' : "{}" },
      }],
    };
    modelReply(response, body, answer, { id: randomUUID(), model: "fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    parentsArrived.resolve();
    releaseChildren.resolve();
    releaseEmbeddedModel.resolve();
    model.closeAllConnections();
    return new Promise((resolve) => model.close(resolve));
  });
  const workerToken = randomUUID();
  const launchWorker = () => start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_MODEL: "fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture",
  }, "Hyperbot worker listening at ");
  let worker = await launchWorker();
  const writes = [];
  const prepared = [];
  const jobs = [];
  let jobsEnabled = true;
  const toolsPlugin = {
    id: "research-host-tools", version: "1", contributes: [toolServices.scoped],
    activate(host) {
      host.contribute(toolServices.scoped, {
        definitions({ appId, hostExecution }) {
          if (appId !== hostApp.id || !hostExecution) return [];
          return [{ binding: "host-research-v1", definition: { name: "host_research", version: "1", description: "Save a host draft.",
            effect: "write", parameters: { type: "object", properties: { document: { type: "string" } },
              required: ["document"], additionalProperties: false } } }];
        },
        async execute(_tool, parameters, context) {
          writes.push({ parameters, callId: context.callId, hosted: context.hostExecution });
          return { content: "Saved draft." };
        },
      });
    },
  };
  const waitTools = {
    id: "research-host-waits", version: "1", contributes: [toolServices.scoped],
    activate(host) {
      const offered = (name, effect) => ({ binding: name, definition: { name, version: "1", description: name,
        effect, parameters: { type: "object", additionalProperties: false } } });
      host.contribute(toolServices.scoped, {
        definitions: ({ appId, hostExecution }) => appId === hostApp.id && hostExecution
          ? [offered("host_approve", "write"), offered("host_child", "read"), ...(jobsEnabled ? [offered("host_job", "read")] : [])] : [],
        async prepareHostApproval(_tool, _params, context) {
          prepared.push(context.callId);
          return { reference: "outside-approval" };
        },
        async execute(tool, _params, { callId, hostExecution }) {
          if (tool.definition.name === "host_approve") throw new Error("Host approval preparation must not execute a write");
          if (tool.definition.name === "host_job") {
            jobs.push(callId);
            return { content: "", wait: { kind: "job", reference: "external-background-job" } };
          }
          const externalId = hostExecution.externalId + ":child";
          return { content: "", wait: { kind: "child", request: { version: 1, externalId, input: "child-output:" + externalId,
            modelRoute: "research-chat", context: { revision: "child-v1", history: [] } } } };
        },
      });
    },
  };
  const schemaLoads = [];
  const catalogApprovals = [];
  let changeSchema = false;
  const deferred = new Map(Array.from({ length: 95 }, (_, index) => [`read_field_${index}`, {
    name: `read_field_${index}`, description: `Read research field ${index}`, effect: "read", version: "1", parameters: largeSchema,
  }]));
  deferred.set(catalogName, { name: catalogName, description: "Publish the final research document",
    effect: "write", version: "1", parameters: finalSchema });
  assert(Buffer.byteLength(JSON.stringify([...deferred.values()])) > 300 * 1024);
  const descriptors = [...deferred.values()].map(({ parameters, ...entry }) => ({
    entry: { ...entry, schemaDigest: toolSchemaDigest(parameters) }, binding: entry.name,
  }));
  const catalogPlugin = {
    id: "research-tool-catalog", version: "1", contributes: [toolServices.scoped],
    activate(host) {
      const allowed = (scope, reference) => scope.appId === hostApp.id && scope.userId === service.id
        && scope.hostExecution?.toolCatalog?.id === reference.id && scope.hostExecution.toolCatalog.version === reference.version;
      host.contribute(toolServices.scoped, {
        definitions: () => [],
        catalog: {
          list(scope, reference) { return allowed(scope, reference) ? descriptors : []; },
          resolve(scope, reference, name) {
            if (!allowed(scope, reference) || !deferred.has(name)) return;
            schemaLoads.push(name);
            const definition = deferred.get(name);
            const parameters = changeSchema ? { ...definition.parameters, additionalProperties: true } : definition.parameters;
            return { binding: name, definition: { ...definition, parameters } };
          },
        },
        async prepareHostApproval(_tool, parameters, { callId }) {
          catalogApprovals.push({ callId, parameters });
          return { reference: "publish-approval" };
        },
        async execute() { assert.fail("A deferred catalog write requires the host's approval and receipt"); },
      });
    },
  };
  const profile = { id: "science-fixture", version: "1", appId: hostApp.id, userId: service.id, botId: bot.id,
    toolCatalogs: [catalogRef, { ...catalogRef, version: "2" }],
    submittedToolCatalogs: [submittedRef],
    modelRoutes: [
      { id: "research-chat", version: "1", model: { id: "host-fixture", acceptsImages: false },
        baseUrl: `http://127.0.0.1:${model.address().port}/host-model/v1`, apiKey: routeKey },
      { id: "alternative", version: "1", model: { id: "other-fixture", acceptsImages: false },
        baseUrl: `http://127.0.0.1:${model.address().port}/other-model/v1`, apiKey: secondRouteKey },
      { id: "host-gateway", version: "1", mode: "execution",
        baseUrl: `http://127.0.0.1:${model.address().port}/gateway/`, apiKey: gatewayKey },
    ] };
  const options = { database, profile: "minimal", worker: { url: worker.address, token: workerToken }, maxActiveRuns: 2,
    plugins: [trustedHostExecutionPlugin([profile]), toolsPlugin, waitTools, catalogPlugin] };
  const adminToken = randomUUID();
  let application;
  t.after(() => application?.close());
  async function launch() {
    const runtime = await activateHyperbotProfile(options);
    application = createApi({ ...runtime.execution, modelCatalog: runtime.modelCatalog,
      token: adminToken, closeStoreOnClose: false, logger: false });
    application.addHook("onClose", () => runtime.host.close());
    const address = await application.listen({ host: "127.0.0.1", port: 0 });
    return { client: new HyperbotClient(address, hostToken), other: new HyperbotClient(address, otherToken),
      operator: new HyperbotClient(address, operatorToken) };
  }
  async function pending(client, externalId) {
    const signal = AbortSignal.timeout(8_000);
    for await (const event of client.hostExecutionEvents(externalId, 0, signal)) {
      if (event.type === "run.state_changed" && event.state === "waiting_user") return event;
    }
    assert.fail("The tool did not reach approval");
  }
  async function waiting(client, externalId, cursor = 0) {
    for await (const event of client.hostExecutionEvents(externalId, cursor, AbortSignal.timeout(8_000))) {
      if (event.type === "tool.waiting") return event;
    }
    assert.fail("The tool did not reach a durable host wait");
  }

  let { client, other, operator } = await launch();
  assert((await client.capabilities()).features.includes("host-executions"));
  assert(!(await other.capabilities()).features.includes("host-executions"));
  const request = { version: 1, externalId: "research-branch:one", input: "Save the current draft.", modelRoute: "research-chat",
    context: { revision: "branch-v3", history: [{ id: "message-41", input: "Previous task", output: "Authoritative history" }],
      protectedInstructions: "Host requires a research receipt." }, budget: { maxModelCalls: 2 } };
  const first = await client.submitHostExecution(request);
  assert.equal(first.contextRevision, "branch-v3");
  assert.equal(first.modelRoute, "research-chat");
  const replay = await client.submitHostExecution({ ...request, context: { ...request.context } });
  assert.equal(replay.run.id, first.run.id);
  await assert.rejects(client.submitHostExecution({ ...request, budget: { maxModelCalls: 3 } }), { status: 409 });
  await assert.rejects(client.submitHostExecution({ ...request, modelRoute: "unregistered-route" }),
    { status: 400, code: "host_model_route_unavailable" });
  await assert.rejects(client.submitHostExecution({ ...request, externalId: "invalid", context: { ...request.context,
    history: [...request.context.history, ...request.context.history] } }), { status: 400 });
  await assert.rejects(other.getHostExecution(request.externalId), { status: 404 });
  await assert.rejects(other.getRun(first.run.id), { status: 404 });
  await assert.rejects(other.hostExecutionEvents(request.externalId).next(), { status: 404 });
  await assert.rejects(other.submitHostExecution(request), { status: 403 });

  const stoppedAt = await pending(client, request.externalId);
  assert.equal(writes.length, 0);
  const context = await client.runContext(first.run.id);
  assert.deepEqual(context.fragments, [{ kind: "source", sourceId: "message-41" }]);
  assert.equal(context.sourceRevision, request.context.revision);
  assert.equal(context.model.id, "host-fixture");
  assert(JSON.stringify(calls[0].messages).includes("Authoritative history"));
  assert(calls[0].messages.some(({ role, content }) => role === "system" && content.includes("Host requires a research receipt.")));
  assert(!JSON.stringify(calls[0].messages).includes("Private Bot context"));

  await application.close();
  ({ client, operator } = await launch());
  assert.equal((await client.getHostExecution(request.externalId)).run.state, "waiting_user");
  const [action] = await operator.listActions(first.run.id);
  assert.equal(action.kind, "approval");
  const decision = { decision: "approve" };
  await assert.rejects(client.resolveAction(action.id, decision), { status: 403, code: "human_action_required" });
  const receipt = await operator.resolveAction(action.id, decision);
  assert.deepEqual(await operator.resolveAction(action.id, decision), receipt);
  const result = await client.waitForRun(first.run.id, undefined, AbortSignal.timeout(8_000));
  assert.equal(result.output, "Research receipt accepted.");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].hosted, { externalId: request.externalId, contextRevision: request.context.revision });
  assert.equal(calls.length, 2);
  assert(calls.every(({ model }) => model === "host-fixture"));
  assert(calls.every(({ messages }) => messages.some(({ role, content }) =>
    role === "system" && content.includes("Host requires a research receipt."))));
  const resumed = await Array.fromAsync(client.hostExecutionEvents(request.externalId, stoppedAt.id));
  assert.deepEqual(resumed.filter(({ callId }) => callId === writes[0].callId).map(({ status }) => status),
    ["ready", "executing", "complete"]);
  assert.equal(resumed.at(-1).state, "succeeded");

  const modelA = { id: "gateway-model/a", acceptsImages: false };
  const modelB = { id: "gateway-model/b", acceptsImages: false };
  const routeA = { ...request, externalId: "scoped-one", modelRoute: "host-gateway", model: modelA };
  const routeB = { ...routeA, externalId: "scoped-two", model: modelB };
  await assert.rejects(client.submitHostExecution({ ...routeA, modelRoute: "research-chat" }),
    { status: 400, code: "host_model_route_unavailable" });
  const { model: _selectedModel, ...missingModel } = routeA;
  await assert.rejects(client.submitHostExecution(missingModel), { status: 400, code: "host_model_route_unavailable" });
  const scoped = await Promise.all([client.submitHostExecution(routeA), client.submitHostExecution(routeB)]);
  assert.deepEqual(scoped.map(({ model }) => model), [modelA, modelB]);
  await assert.rejects(client.submitHostExecution({ ...routeA, model: modelB }), { status: 409 });
  const scopedResults = await Promise.all(scoped.map(({ run }) => client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000))));
  assert.deepEqual(scopedResults.map(({ output }) => output), ["Gateway handled gateway-model/a.", "Gateway handled gateway-model/b."]);
  const laterExecutionPaths = new Set(["/gateway/long-history/v1/chat/completions", "/gateway/native-memory-capture/v1/chat/completions"]);
  assert.deepEqual(new Map(gatewayCalls.filter(({ path }) => !laterExecutionPaths.has(path))
    .map(({ path, model }) => [path, model])), new Map([...executionModels].filter(([path]) => !laterExecutionPaths.has(path))));
  assert.deepEqual((await client.runContext(scoped[0].run.id)).model, modelA);

  const historyCode = "ORBIT-771";
  const longHistory = Array.from({ length: 18 }, (_, index) => ({
    id: `research-history-${index}`,
    input: `Research question ${index}. ${index === 0 ? historyCode : "routine observation"} ${"x".repeat(1_200)}`,
    output: `Research finding ${index}. ${index === 0 ? historyCode : "routine result"} ${"y".repeat(1_200)}`,
  }));
  const compacted = await client.submitHostExecution({ ...routeA, externalId: "long-history",
    input: "Continue from the authorized research history.",
    context: { revision: "research-history-v1", history: longHistory } });
  const compactedResult = await client.waitForRun(compacted.run.id, undefined, AbortSignal.timeout(12_000));
  assert.deepEqual([compactedResult.state, compactedResult.output], ["succeeded", "Gateway handled gateway-model/a."], compactedResult.error);
  const compressionCalls = gatewayCalls.filter(({ path, compacting: isCompacting }) =>
    path === "/gateway/long-history/v1/chat/completions" && isCompacting);
  assert.equal(compressionCalls.length, 1, "Agent Core must compact the supplied ScienceDiscovery history");
  assert(compressionCalls[0].prompt.includes(historyCode));
  assert.equal(gatewayCalls.filter(({ path }) => path === "/gateway/long-history/v1/chat/completions").length, 2,
    "both native compaction and the run model must use the selected ScienceDiscovery gateway");
  const compactedContext = await client.runContext(compacted.run.id);
  assert.equal(compactedContext.sourceRevision, "research-history-v1");
  assert.equal(compactedContext.strategy.id, "agent-core-full-compact");
  assert(compactedContext.modelHistory.historySummaries.some((summary) => summary.includes(historyCode)));

  const memoryStatement = "I always prefer numbered steps in research reports.";
  const memoryRun = await client.submitHostExecution({ ...routeA, externalId: "native-memory-capture",
    input: memoryStatement, context: { revision: "memory-input-v1", history: [] } });
  const memoryResult = await client.waitForRun(memoryRun.run.id, undefined, AbortSignal.timeout(12_000));
  assert.equal(memoryResult.state, "succeeded", memoryResult.error);
  const memoryDeadline = Date.now() + 10_000;
  while (Date.now() < memoryDeadline && !gatewayCalls.some(({ path, prompt }) =>
    path === "/gateway/native-memory-capture/v1/chat/completions" && prompt.includes("HX-1"))) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const memoryGatewayCalls = gatewayCalls.filter(({ path }) => path === "/gateway/native-memory-capture/v1/chat/completions");
  assert(memoryGatewayCalls.length >= 2, "native memory extraction must call the per-run gateway after the main response");
  assert(memoryGatewayCalls.some(({ prompt }) => prompt.includes("HX-1") && prompt.includes(memoryStatement)),
    "Agent Core must extract memory from the host-authorized request through the selected ScienceDiscovery gateway");

  const capped = await client.submitHostExecution({ ...request, externalId: "budget-test", budget: { maxModelCalls: 1 } });
  await pending(client, capped.externalId);
  const [cappedAction] = await operator.listActions(capped.run.id);
  await operator.resolveAction(cappedAction.id, decision);
  assert.equal((await client.waitForRun(capped.run.id, undefined, AbortSignal.timeout(8_000))).error, "model_budget_exceeded");
  assert.equal(calls.length, 3);
  const cancellable = await client.submitHostExecution({ ...request, externalId: "cancel-test", modelRoute: "alternative" });
  await pending(client, cancellable.externalId);
  assert.equal(calls.at(-1).model, "other-fixture");
  await assert.rejects(client.cancelHostExecution(cancellable.externalId, 3), { status: 409 });
  assert.equal((await client.cancelHostExecution(cancellable.externalId, 0)).run.state, "cancelled");
  assert.equal(writes.length, 2);

  const [approval, job] = await Promise.all([
    client.submitHostExecution({ ...request, externalId: "outside-approval", input: "external approval with owned result" }),
    client.submitHostExecution({ ...request, externalId: "outside-job", input: "background job with owned result" }),
  ]);
  const [waitApproval, waitJob] = await Promise.all([waiting(client, approval.externalId), waiting(client, job.externalId)]);
  assert.equal(waitApproval.wait.kind, "approval");
  assert.equal(waitJob.wait.kind, "job");
  assert.deepEqual(await operator.listActions(approval.run.id), []);
  await application.close();
  await stop(worker.child);
  worker = await launchWorker();
  options.worker.url = worker.address;
  ({ client, other } = await launch());
  assert.deepEqual((await client.getHostExecution(approval.externalId)).wait, waitApproval.wait);
  assert.deepEqual((await client.getHostExecution(job.externalId)).wait, waitJob.wait);
  const approveResult = { ok: true, content: "host approval completed the write" };
  await assert.rejects(other.resolveHostTool(approval.externalId, waitApproval.wait.callId, approveResult), { status: 404 });
  const approvalReceipt = await client.resolveHostTool(approval.externalId, waitApproval.wait.callId, approveResult);
  assert.deepEqual(await client.resolveHostTool(approval.externalId, waitApproval.wait.callId, approveResult), approvalReceipt);
  await assert.rejects(client.resolveHostTool(approval.externalId, waitApproval.wait.callId, { ...approveResult, content: "different" }),
    { status: 409, code: "host_tool_resolution_conflict" });
  await client.resolveHostTool(job.externalId, waitJob.wait.callId, { ok: true, content: "background job finished" });
  assert.equal((await client.waitForRun(approval.run.id, undefined, AbortSignal.timeout(8_000))).output, approveResult.content);
  assert.equal((await client.waitForRun(job.run.id, undefined, AbortSignal.timeout(8_000))).output, "background job finished");
  assert.deepEqual(await client.resolveHostTool(approval.externalId, waitApproval.wait.callId, approveResult), approvalReceipt);
  assert.deepEqual(prepared, [waitApproval.wait.callId]);
  assert.deepEqual(jobs, [waitJob.wait.callId]);
  const replayed = await Array.fromAsync(client.hostExecutionEvents(approval.externalId, waitApproval.id));
  assert.equal(replayed.filter(({ type }) => type === "tool.wait_resolved").length, 1);
  assert.equal(replayed.at(-1).state, "succeeded");
  const cancelledJob = await client.submitHostExecution({ ...request, externalId: "cancelled-job", input: "background job to cancel" });
  const cancelledWait = await waiting(client, cancelledJob.externalId);
  const cancelled = await client.cancelHostExecution(cancelledJob.externalId, 0);
  assert.equal(cancelled.run.state, "cancelled");
  assert.equal(cancelled.wait, undefined);
  assert.deepEqual(await client.cancelHostExecution(cancelledJob.externalId, 0), cancelled);
  await assert.rejects(client.resolveHostTool(cancelledJob.externalId, cancelledWait.wait.callId, { ok: true, content: "late result" }),
    { status: 409, code: "host_tool_wait_closed" });

  const parents = await Promise.all(["one", "two"].map((id) =>
    client.submitHostExecution({ ...request, externalId: "parent:" + id, input: "parent:" + id })));
  const parentWaits = await Promise.all(parents.map(({ externalId }) => waiting(client, externalId)));
  assert(parentWaits.every(({ wait }) => wait.kind === "child"));
  const childDeadline = AbortSignal.timeout(8_000);
  await Promise.race([childModelsArrived.promise, new Promise((_, reject) => {
    childDeadline.addEventListener("abort", () => reject(new Error("Both children must reach the model while their parents wait")), { once: true });
  })]);
  for (const [index, parent] of parents.entries()) {
    assert.equal((await client.getHostExecution(parent.externalId)).run.state, "waiting_child");
    const child = await client.getHostExecution(parentWaits[index].wait.reference);
    assert.equal(child.run.state, "running");
  }
  releaseChildren.resolve();
  const results = await Promise.all(parents.map(({ run }) => client.waitForRun(run.id, undefined, AbortSignal.timeout(8_000))));
  assert.deepEqual(results.map(({ output }) => output), ["child-output:parent:one:child", "child-output:parent:two:child"]);

  const revokedJob = await client.submitHostExecution({ ...request, externalId: "revoked-job", input: "background job to revoke" });
  const revokedWait = await waiting(client, revokedJob.externalId);
  await application.close();
  jobsEnabled = false;
  ({ client } = await launch());
  assert.equal((await client.getHostExecution(revokedJob.externalId)).run.state, "interrupted");
  await assert.rejects(client.resolveHostTool(revokedJob.externalId, revokedWait.wait.callId, { ok: true, content: "late result" }),
    { status: 409, code: "host_tool_wait_closed" });

  const submittedRequest = { ...request, externalId: "submitted-catalog", input: "Call the host-owned tool.",
    budget: { maxModelCalls: 3 },
    context: { ...request.context, protectedInstructions: `${"Keep all supplied instructions. ".repeat(500)}End of the protected instructions.` },
    toolCatalog: submittedRef, tools: [
      ...Array.from({ length: 40 }, (_, index) => ({ name: `host_eager_${index}`, description: "Eager host fixture.", parameters: submittedSchema })),
      { name: "submitted_deferred", description: "Echo a host value.", parameters: submittedSchema, discover: true },
      { name: "submitted_unused", description: "Remain hidden.", parameters: largeSchema, discover: true },
    ] };
  await assert.rejects(client.submitHostExecution({ ...submittedRequest, toolCatalog: catalogRef }),
    { status: 400, code: "host_tool_catalog_unavailable" });
  const hostOwned = await client.submitHostExecution(submittedRequest);
  const { wait: invocationWait, id: invocationCursor } = await waiting(client, hostOwned.externalId);
  assert.equal(invocationWait.requiresClaim, true);
  const claimant = randomUUID();
  const toolResult = { ok: true, content: "Host supplied result." };
  await assert.rejects(client.resolveHostTool(hostOwned.externalId, invocationWait.callId, toolResult),
    { status: 409, code: "host_tool_claim_required" });
  const invocation = await client.claimHostTool(hostOwned.externalId, invocationWait.callId, claimant);
  assert.deepEqual(invocation, { callId: invocationWait.callId, modelToolCallId: "host-owned-call", name: "submitted_deferred",
    parameters: { value: "private argument" } });
  await application.close();
  await stop(worker.child);
  worker = await launchWorker();
  options.worker.url = worker.address;
  ({ client, other } = await launch());
  assert.deepEqual(await client.claimHostTool(hostOwned.externalId, invocationWait.callId, claimant), invocation);
  await assert.rejects(client.claimHostTool(hostOwned.externalId, invocationWait.callId, randomUUID()),
    { status: 409, code: "host_tool_already_claimed" });
  await assert.rejects(other.claimHostTool(hostOwned.externalId, invocationWait.callId, claimant), { status: 404 });
  const receiptWithClaim = { ...toolResult, claimant };
  const claimedReceipt = await client.resolveHostTool(hostOwned.externalId, invocationWait.callId, receiptWithClaim);
  assert.deepEqual(await client.resolveHostTool(hostOwned.externalId, invocationWait.callId, receiptWithClaim), claimedReceipt);
  assert.equal((await client.waitForRun(hostOwned.run.id, undefined, AbortSignal.timeout(8_000))).output, toolResult.content);
  const claimedTrail = await Array.fromAsync(client.hostExecutionEvents(hostOwned.externalId, invocationCursor));
  assert(!JSON.stringify(claimedTrail).includes("private argument"));

  const publishRequest = { ...request, externalId: "catalog-write", input: "catalog publish", toolCatalog: catalogRef, budget: { maxModelCalls: 4 } };
  await assert.rejects(client.submitHostExecution({ ...publishRequest, toolCatalog: { ...catalogRef, version: "99" } }),
    { status: 400, code: "host_tool_catalog_unavailable" });
  const publish = await client.submitHostExecution(publishRequest);
  assert.deepEqual(publish.toolCatalog, catalogRef);
  await assert.rejects(client.submitHostExecution({ ...publishRequest, toolCatalog: { ...catalogRef, version: "2" } }), { status: 409 });
  const publishWait = await waiting(client, publish.externalId);
  assert.deepEqual([...new Set(schemaLoads)], [catalogName]);
  assert.deepEqual(catalogApprovals, [{ callId: publishWait.wait.callId, parameters: { document: "draft" } }]);
  const toolNames = ({ tools }) => tools.map(({ function: tool }) => tool.name);
  assert(toolNames(catalogCalls[0]).includes("tool_search"));
  assert(!toolNames(catalogCalls[0]).includes(catalogName));
  assert.deepEqual(catalogCalls[1].tools.find(({ function: tool }) => tool.name === catalogName).function.parameters, finalSchema);
  assert(!JSON.stringify(catalogCalls).includes("deferred-schema-sentinel"));
  await application.close();
  await stop(worker.child);
  worker = await launchWorker();
  options.worker.url = worker.address;
  ({ client } = await launch());
  const resumedCatalog = await client.getHostExecution(publish.externalId);
  assert.deepEqual(resumedCatalog.toolCatalog, catalogRef);
  assert.deepEqual(resumedCatalog.wait, publishWait.wait);
  const publishResult = { ok: true, content: "Research document published by the host." };
  await client.resolveHostTool(publish.externalId, publishWait.wait.callId, publishResult);
  assert.equal((await client.waitForRun(publish.run.id, undefined, AbortSignal.timeout(8_000))).output, publishResult.content);
  assert.deepEqual(catalogCalls[2].tools.find(({ function: tool }) => tool.name === catalogName).function.parameters, finalSchema);
  assert.equal(catalogApprovals.length, 1);
  assert.deepEqual([...new Set(schemaLoads)], [catalogName]);

  const invalidCall = await client.submitHostExecution({ ...publishRequest, externalId: "catalog-invalid", input: "catalog publish invalid" });
  assert.equal((await client.waitForRun(invalidCall.run.id, undefined, AbortSignal.timeout(8_000))).output,
    "Tool unavailable or arguments invalid.");
  assert.equal(catalogApprovals.length, 1);
  const staleCatalog = await client.submitHostExecution({ ...publishRequest, externalId: "stale-catalog" });
  const staleWait = await waiting(client, staleCatalog.externalId);
  await application.close();
  changeSchema = true;
  ({ client } = await launch());
  assert.equal((await client.getHostExecution(staleCatalog.externalId)).run.state, "interrupted");
  await assert.rejects(client.resolveHostTool(staleCatalog.externalId, staleWait.wait.callId, publishResult),
    { status: 409, code: "host_tool_wait_closed" });
  await assert.rejects(client.retryHostExecution(staleCatalog.externalId, 0), { status: 409, code: "host_retry_unavailable" });
  await assert.rejects(client.retryHostExecution(revokedJob.externalId, 0), { status: 409, code: "host_retry_unavailable" });

  const parallelRequest = { ...request, externalId: "concurrent-host-tools", input: "Run two concurrent host tools.",
    budget: { maxModelCalls: 3 }, toolCatalog: submittedRef, tools: [
      { name: "concurrent_host_tool", description: "Concurrency-safe host tool.", parameters: submittedSchema, concurrencySafe: true },
      { name: "serial_host_tool", description: "Serial host tool.", parameters: submittedSchema },
    ] };
  await assert.rejects(client.submitHostExecution({ ...parallelRequest, externalId: "bad-concurrency-flag",
    tools: [{ name: "bad_tool", description: "Bad flag.", parameters: submittedSchema, concurrencySafe: "yes" }] }), { status: 400 });
  const parallel = await client.submitHostExecution(parallelRequest);
  const parallelWaits = [];
  for await (const event of client.hostExecutionEvents(parallel.externalId, 0, AbortSignal.timeout(8_000))) {
    if (event.type === "tool.waiting") {
      parallelWaits.push(event.wait);
      if (parallelWaits.length === 2) break;
    }
  }
  assert.equal(parallelWaits.length, 2);
  const parallelView = await client.getHostExecution(parallel.externalId);
  assert.deepEqual(parallelView.wait, parallelWaits[0]);
  assert.deepEqual(parallelView.waits, parallelWaits);
  const parallelClaimant = randomUUID();
  const [invA, invB] = await Promise.all([
    client.claimHostTool(parallel.externalId, parallelWaits[0].callId, parallelClaimant),
    client.claimHostTool(parallel.externalId, parallelWaits[1].callId, parallelClaimant),
  ]);
  assert.deepEqual([invA.parameters, invB.parameters], [{ value: "alpha" }, { value: "beta" }]);
  // Resolve out of order: second wait first, then first wait.
  await client.resolveHostTool(parallel.externalId, parallelWaits[1].callId, { ok: true, content: "Second result", claimant: parallelClaimant });
  assert.equal((await client.getHostExecution(parallel.externalId)).run.state, "running");
  await client.resolveHostTool(parallel.externalId, parallelWaits[0].callId, { ok: true, content: "First result", claimant: parallelClaimant });
  assert.equal((await client.waitForRun(parallel.run.id, undefined, AbortSignal.timeout(8_000))).output, "First result | Second result");

  const serial = await client.submitHostExecution({ ...parallelRequest, externalId: "serial-host-tools", input: "Run two serial host tools." });
  const firstSerial = await waiting(client, serial.externalId);
  assert.equal((await client.getHostExecution(serial.externalId)).waits, undefined);
  const serialClaimant = randomUUID();
  await client.claimHostTool(serial.externalId, firstSerial.wait.callId, serialClaimant);
  await client.resolveHostTool(serial.externalId, firstSerial.wait.callId, { ok: true, content: "Serial one", claimant: serialClaimant });
  const secondSerial = await waiting(client, serial.externalId, firstSerial.id);
  await client.claimHostTool(serial.externalId, secondSerial.wait.callId, serialClaimant);
  await client.resolveHostTool(serial.externalId, secondSerial.wait.callId, { ok: true, content: "Serial two", claimant: serialClaimant });
  assert.equal((await client.waitForRun(serial.run.id, undefined, AbortSignal.timeout(8_000))).output, "Serial one | Serial two");

  const finalized = await client.submitHostExecution({
    ...parallelRequest, externalId: "host-budget-finalization", input: "Finalize when host budget ends.",
    budget: { maxModelCalls: 5 },
  });
  let finalizeCursor = 0;
  for (let step = 0; step < 4; step += 1) {
    const waited = await waiting(client, finalized.externalId, finalizeCursor);
    finalizeCursor = waited.id;
    const claimant = randomUUID();
    await client.claimHostTool(finalized.externalId, waited.wait.callId, claimant);
    await client.resolveHostTool(finalized.externalId, waited.wait.callId, { ok: true, content: `obs-${step + 1}`, claimant });
  }
  const finalizedRun = await client.waitForRun(finalized.run.id, undefined, AbortSignal.timeout(8_000));
  assert.equal(finalizedRun.state, "succeeded");
  assert.equal(finalizedRun.output, "Finalized within host budget.");

  const safeRequest = { ...request, externalId: "retry-safe", input: "Retry a read-only task.", budget: { maxModelCalls: 1 } };
  const interrupted = await client.submitHostExecution(safeRequest);
  const reachModelDeadline = AbortSignal.timeout(8_000);
  await Promise.race([retryModelReached.promise, new Promise((_, reject) => {
    reachModelDeadline.addEventListener("abort", () => reject(new Error("Retry fixture did not reach the model")), { once: true });
  })]);
  await stop(worker.child);
  const lost = await client.waitForRun(interrupted.run.id, undefined, AbortSignal.timeout(8_000));
  assert.equal(lost.state, "interrupted");
  assert.equal(lost.error, "worker_disconnected");
  await application.close();
  worker = await launchWorker();
  options.worker.url = worker.address;
  ({ client, other } = await launch());
  const priorEvents = await Array.fromAsync(client.hostExecutionEvents(interrupted.externalId));
  await assert.rejects(other.retryHostExecution(interrupted.externalId, 0), { status: 404 });
  await assert.rejects(client.retryHostExecution(interrupted.externalId, 1), { status: 409, code: "run_attempt_changed" });
  const [restarted, repeatedRetry] = await Promise.all([
    client.retryHostExecution(interrupted.externalId, 0), client.retryHostExecution(interrupted.externalId, 0),
  ]);
  assert.equal(restarted.run.id, interrupted.run.id);
  assert.equal(repeatedRetry.run.id, interrupted.run.id);
  assert.equal(restarted.run.attempt, 1);
  assert.equal(repeatedRetry.run.attempt, 1);
  const retryEvents = await Array.fromAsync(client.hostExecutionEvents(interrupted.externalId, priorEvents.at(-1).id, AbortSignal.timeout(8_000)));
  assert.equal(retryEvents.at(-1).state, "succeeded");
  assert(retryEvents.every((event) => event.attempt === 1));
  assert.equal((await client.getHostExecution(interrupted.externalId)).run.output, "Recovered with the same task input.");
  assert.equal(retryModelCalls, 2);
  await application.close();
  application = undefined;

  const inspection = new DatabaseSync(database, { readOnly: true });
  try {
    for (const table of ["host_executions", "agent_requests", "agent_windows"]) {
      const state = JSON.stringify(inspection.prepare(`SELECT * FROM ${table}`).all());
      assert(!state.includes(routeKey) && !state.includes(secondRouteKey) && !state.includes(gatewayKey));
    }
    const snapshot = JSON.parse(inspection.prepare("SELECT body FROM agent_requests WHERE run_id = ?").get(publish.run.id).body);
    assert.equal(snapshot.toolCatalog.entries.length, 96);
    assert(snapshot.toolCatalog.entries.every((entry) => !("parameters" in entry)));
  } finally { inspection.close(); }

  const embedded = await openHyperbot(options);
  try {
    const subject = embedded.store.access.resolve(hostToken);
    const same = embedded.hostExecutions.submit(request, subject);
    assert.equal(same.created, false);
    assert.equal(same.execution.run.id, first.run.id);
    assert.deepEqual(embedded.hostExecutions.events(request.externalId, stoppedAt.id, subject).events, resumed);
    assert.deepEqual(await Array.fromAsync(embedded.hostExecutions.subscribe(request.externalId, stoppedAt.id, subject)), resumed);
    const observed = embedded.hostExecutions.submit({ ...request, externalId: "embedded-observed", input: "Observe an embedded execution." }, subject);
    const otherSubject = embedded.store.access.resolve(otherToken);
    assert.equal(embedded.hostExecutions.subscribe(observed.execution.externalId, 0, otherSubject), undefined);
    const observedEvents = [];
    for await (const event of embedded.hostExecutions.subscribe(observed.execution.externalId, 0, subject, AbortSignal.timeout(8_000))) {
      observedEvents.push(event);
      if (event.type === "model.call_started") releaseEmbeddedModel.resolve();
    }
    assert.equal(observedEvents.at(-1).state, "succeeded");
    const usage = observedEvents.find(({ type }) => type === "model.usage_reported");
    assert.deepEqual(usage?.usage, { status: "known", inputTokens: 4, outputTokens: 2 });
    assert(observedEvents.some(({ type, callId }) => type === "model.call_started" && callId === usage.callId));
    assert.equal(embedded.hostExecutions.get(observed.execution.externalId, subject).run.output, "Observed in process.");
    assert.deepEqual(embedded.hostExecutions.retry(interrupted.externalId, subject, 0), {
      execution: embedded.hostExecutions.get(interrupted.externalId, subject), created: false,
    });
  } finally {
    await embedded.close();
  }
});
