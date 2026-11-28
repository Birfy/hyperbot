import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { forwardModelArts, modelArtsSettings } from "./support/live-dependencies.mjs";

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

test("the exact DeepSeek version needs its configured ModelArts endpoint", () => {
  const env = { HYPERBOT_MODEL: "deepseek-v4-flash", HYPERBOT_MODEL_KEY: "fixture" };
  assert.throws(() => modelArtsSettings(env), /HYPERBOT_MODEL_URL/);
  assert.throws(() => modelArtsSettings({ ...env, HYPERBOT_MODEL_URL: "http://model.example/v2/infer/tool-use/v1" }), /HTTPS/);
  const settings = modelArtsSettings({ ...env, HYPERBOT_MODEL_URL: "https://model.example/v2/infer/tool-use/v1/" });
  assert.equal(settings.model, env.HYPERBOT_MODEL);
  assert.equal(settings.endpointType, "modelarts-online");
  assert.equal(settings.url.pathname, "/v2/infer/tool-use/v1");
});

test("the live model relay preserves the requested model, tool schema and upstream stream", async (t) => {
  const observed = [];
  const stream = 'data: {"choices":[{"delta":{"content":"first"}}]}\n\ndata: [DONE]\n\n';
  const upstream = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    observed.push([request.url, request.headers.authorization, Buffer.concat(chunks).toString()]);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(stream);
  });
  const model = "deepseek-v4-flash";
  const relay = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    await forwardModelArts({ model, key: "acceptance-fixture-key", url: new URL("/v2/infer/tool-use/v1", upstream) },
      request, response, raw, JSON.parse(raw));
  });
  const url = new URL("/v1/chat/completions", relay);
  const body = JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "Run the granted tool." }],
    tools: [{ type: "function", function: { name: "granted_tool", parameters: { type: "object" } } }],
  }, null, 2);
  const reply = await fetch(url, { method: "POST", body });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("content-type"), "text/event-stream");
  assert.equal(await reply.text(), stream);
  assert.deepEqual(observed, [["/v2/infer/tool-use/v1/chat/completions", "Bearer acceptance-fixture-key", body]]);
  assert.equal((await fetch(url, { method: "POST", body: '{"model":"another-model"}' })).status, 400);
  assert.equal(observed.length, 1);
});
