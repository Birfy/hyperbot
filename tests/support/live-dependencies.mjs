import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export function modelArtsSettings(env = process.env) {
  const model = env.HYPERBOT_MODEL?.trim();
  const key = env.HYPERBOT_MODEL_KEY?.trim();
  const baseUrl = env.HYPERBOT_MODEL_URL?.trim();
  const missing = [
    ...(!model ? ["HYPERBOT_MODEL"] : []),
    ...(!key ? ["HYPERBOT_MODEL_KEY"] : []),
    ...(model === "deepseek-v4-flash" && !baseUrl ? ["HYPERBOT_MODEL_URL"] : []),
  ];
  assert.ok(!missing.length, `Set ${missing.join(", ")} for the enabled Huawei Cloud service`);
  const url = URL.parse(baseUrl || "https://api.modelarts-maas.com/openai/v1");
  assert.ok(url, "Set a valid Huawei Cloud inference URL");
  const path = url.pathname.replace(/\/$/, "");
  const maas = /^api(?:-[a-z0-9-]+)?\.modelarts-maas\.com$/.test(url.hostname) && path === "/openai/v1";
  const onlineService = /^\/v2\/infer\/[\w-]+\/v1$/.test(path);
  assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    && ((maas && !url.port) || onlineService), "Use a Huawei Cloud MaaS or ModelArts online inference HTTPS base URL");
  url.pathname = path;
  return { model, key, url, endpointType: maas ? "maas" : "modelarts-online" };
}

export function composioSettings(env = process.env) {
  const apiKey = env.HYPERBOT_COMPOSIO_API_KEY?.trim();
  const remoteId = env.HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID?.trim();
  const userId = env.HYPERBOT_COMPOSIO_LIVE_USER_ID?.trim();
  const authConfigId = env.HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID?.trim();
  const repo = env.HYPERBOT_COMPOSIO_LIVE_REPO?.trim().match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/);
  assert.ok(apiKey && remoteId && userId && authConfigId && repo, "Configure the Composio live test account and repository");
  return { apiKey, remoteId, userId, authConfigId, repository: { owner: repo[1], repo: repo[2] } };
}

export async function activeGithubTrigger({ apiKey, remoteId, authConfigId, repository }, id) {
  assert.ok(/^ti_[\w-]{1,128}$/.test(id ?? ""), "Set HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID to the active test trigger");
  const serverRequire = createRequire(new URL("../../apps/server/package.json", import.meta.url));
  const { Composio } = serverRequire("@composio/core");
  const client = new Composio({ apiKey });
  let result;
  try {
    result = await client.triggers.listActive({
      triggerIds: [id], connectedAccountIds: [remoteId], authConfigIds: [authConfigId],
      triggerNames: ["GITHUB_COMMIT_EVENT"],
    }, { signal: AbortSignal.timeout(15_000), maxRetries: 0 });
  } catch {
    throw new Error("Could not verify the active Composio test trigger");
  }
  const instance = result.items.find((entry) => entry.id === id && entry.connectedAccountId === remoteId
    && entry.triggerName === "GITHUB_COMMIT_EVENT" && !entry.disabledAt);
  assert.ok(instance && ["owner", "repo"].every((key) => typeof instance.triggerConfig[key] === "string"
    && instance.triggerConfig[key].toLowerCase() === repository[key].toLowerCase()),
  "The Composio trigger must be enabled for the configured account and test repository");
  return instance.id;
}

export async function forwardModelArts({ model, key, url }, request, response, raw, body) {
  if (request.method !== "POST" || request.url !== "/v1/chat/completions" || body.model !== model) {
    response.writeHead(400).end();
    return false;
  }
  const disconnected = new AbortController();
  response.once("close", () => { if (!response.writableFinished) disconnected.abort(); });
  const completions = new URL(`${url.pathname}/chat/completions`, url);
  try {
    const upstream = await fetch(completions, {
      method: "POST", redirect: "error", body: raw, headers: {
        "content-type": "application/json", authorization: `Bearer ${key}`,
      },
      signal: AbortSignal.any([disconnected.signal, AbortSignal.timeout(90_000)]),
    });
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), response);
    else response.end();
    return upstream.ok;
  } catch {
    if (response.headersSent) response.destroy();
    else if (!response.destroyed) response.writeHead(502).end();
    return false;
  }
}
