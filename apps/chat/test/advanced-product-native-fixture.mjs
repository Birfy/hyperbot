import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";
import { modelReply } from "../../../tests/support/openai.mjs";
import { start, stop } from "../../../tests/support/process.mjs";

export async function nativeProduct(t, respond, { configure, workerEnv, apiEnv, models } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-hx-"));
  const model = "hyperbot-product-e2e";
  const token = randomUUID();
  const workerToken = randomUUID();
  const database = join(directory, "state.sqlite");
  let api, worker;
  const provider = createServer(async (request, response) => {
    try {
      if (models && request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models.map((id) => ({ id })) }));
        return;
      }
      assert.equal(request.url, "/v1/chat/completions");
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
      const { usage, ...reply } = await respond(body, request);
      if (!response.destroyed) modelReply(response, body, reply, { id: randomUUID(), model: body.model ?? model, usage });
    } catch (error) {
      t.diagnostic(error.stack);
      response.writeHead(500).end();
    }
  });
  const closed = new Set();
  t.after(async () => {
    try {
      if (api) await stop(api.child);
      if (worker) await stop(worker.child);
      for (const close of closed) await close();
    } finally {
      provider.closeAllConnections();
      await new Promise((resolve) => provider.close(resolve));
      await rm(directory, { recursive: true, force: true });
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const extraApiEnv = await configure?.({ directory, database, onClose: (close) => closed.add(close) });

  async function boot({ replaceWorker = false } = {}) {
    if (api) await stop(api.child);
    if (worker && replaceWorker) {
      await stop(worker.child);
      worker = undefined;
    }
    worker ??= await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
      HYPERBOT_MODEL: model, HYPERBOT_MODEL_KEY: "loopback-fixture", HYPERBOT_MODEL_ACCEPTS_IMAGES: "1",
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${provider.address().port}/v1`,
      HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", ...workerEnv,
    }, "Hyperbot worker listening at ");
    api = await start(t, process.execPath, "apps/server/dist/main.js", {
      HYPERBOT_DB: database, HYPERBOT_PROFILE: "application", HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_COMPOSIO_API_KEY: "",
      HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: token, HYPERBOT_WORKER_URL: worker.address, HYPERBOT_WORKER_TOKEN: workerToken,
      ...apiEnv, ...extraApiEnv,
    }, "Hyperbot API listening at ");
    return { client: new HyperbotClient(api.address, token), address: api.address };
  }
  return { ...await boot(), boot, token, directory };
}

export function modelTurn(body) {
  function contextOf(content) {
    if (typeof content !== "string") return;
    if (!content.startsWith("{")) return { current_request: content };
    try {
      const parsed = JSON.parse(content);
      if (typeof parsed.current_request === "string") return parsed;
    } catch {
      return { current_request: content };
    }
    return { current_request: content };
  }
  const context = body.messages.filter(({ role }) => role === "user").map(({ content }) => contextOf(content)).filter(Boolean);
  return {
    context: context.findLast((turn) => turn.input_artifacts?.length) ?? context.at(-1), contextTurns: context,
    results: body.messages.filter(({ role }) => role === "tool"),
    call(id, name, args) {
      assert(body.tools.some(({ function: tool }) => tool.name === name), `Missing tool ${name}`);
      return { role: "assistant", content: null, tool_calls: [
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
      ] };
    },
  };
}

export const answer = (content) => ({ role: "assistant", content });

export async function postFiles(client, bot, input, files) {
  const conversation = await client.createConversation(bot.id);
  const attachments = [];
  for (const { name, bytes } of files) {
    attachments.push(await client.uploadArtifact(name, new Blob([bytes]), randomUUID()));
  }
  const { runs: [run] } = await client.postMessage(conversation.id, { input, artifactIds: attachments.map(({ id }) => id) }, randomUUID());
  return { run, conversation, attachments };
}
