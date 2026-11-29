import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const githubTrigger = "GITHUB_COMMIT_EVENT";
const commitSha = /^[0-9a-f]{40}$/i;
const acceptanceFile = "hyperbot-acceptance-event.txt";

function composioTriggers(apiKey) {
  const requireComposio = createRequire(new URL("../../packages/composio/package.json", import.meta.url));
  const { Composio } = requireComposio("@composio/core");
  return new Composio({ apiKey }).triggers;
}

export function realtimeSubscription(triggers) {
  return {
    async subscribe(callback, filters, onError, signal) {
      await triggers.subscribe(callback, filters, onError);
      signal.throwIfAborted();
      // Composio 0.32.0 returns after binding handlers, before Pusher confirms the subscription.
      const channel = triggers.pusherService?.connection?.channel;
      assert.ok(typeof channel?.subscribed === "boolean" && typeof channel.bind === "function"
        && typeof channel.unbind === "function", "The pinned Composio SDK did not expose its realtime channel");
      if (channel.subscribed) return;

      const { promise, resolve, reject } = Promise.withResolvers();
      const event = "pusher:subscription_succeeded";
      const abort = () => reject(signal.reason);
      channel.bind(event, resolve);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await promise;
      } finally {
        channel.unbind(event, resolve);
        signal.removeEventListener("abort", abort);
      }
    },
    unsubscribe: () => triggers.unsubscribe(),
  };
}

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
  assert.ok(apiKey && remoteId && userId && authConfigId && repo && ![".", ".."].includes(repo[2]),
    "Configure the Composio live test account and repository");
  return { apiKey, remoteId, userId, authConfigId, repository: { owner: repo[1], repo: repo[2] } };
}

export function githubAcceptanceToken(repository, env = process.env) {
  const token = env.HYPERBOT_GITHUB_ACCEPTANCE_TOKEN?.trim();
  assert.ok(token, "Set HYPERBOT_GITHUB_ACCEPTANCE_TOKEN for the dedicated GitHub test repository");
  assert.notEqual(`${repository.owner}/${repository.repo}`.toLowerCase(), env.GITHUB_REPOSITORY?.toLowerCase(),
    "The GitHub acceptance repository must be separate from the CI repository");
  return token;
}

export async function activeGithubTrigger({ apiKey, remoteId, authConfigId, repository }, id, triggers) {
  assert.ok(/^ti_[\w-]{1,128}$/.test(id ?? ""), "Set HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID to the active test trigger");
  triggers ??= composioTriggers(apiKey);
  let result;
  try {
    result = await triggers.listActive({
      triggerIds: [id], connectedAccountIds: [remoteId], authConfigIds: [authConfigId],
      triggerNames: [githubTrigger],
    }, { signal: AbortSignal.timeout(15_000), maxRetries: 0 });
  } catch {
    throw new Error("Could not verify the active Composio test trigger");
  }
  const instance = result.items.find((entry) => entry.id === id && entry.connectedAccountId === remoteId
    && entry.triggerName === githubTrigger && !entry.disabledAt);
  assert.ok(instance && ["owner", "repo"].every((key) => typeof instance.triggerConfig[key] === "string"
    && instance.triggerConfig[key].toLowerCase() === repository[key].toLowerCase()),
  "The Composio trigger must be enabled for the configured account and test repository");
  return instance.id;
}

export async function verifyLiveGroupSetup(env = process.env, { triggers, request = fetch } = {}) {
  const required = ["HYPERBOT_MODEL", "HYPERBOT_MODEL_KEY", "HYPERBOT_COMPOSIO_API_KEY",
    "HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID", "HYPERBOT_COMPOSIO_LIVE_USER_ID", "HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID",
    "HYPERBOT_COMPOSIO_LIVE_REPO", "HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID", "HYPERBOT_GITHUB_ACCEPTANCE_TOKEN"];
  const missing = required.filter((name) => !env[name]?.trim());
  assert.ok(!missing.length, `Missing live group configuration: ${missing.join(", ")}`);
  modelArtsSettings(env);
  const connection = composioSettings(env);
  const token = githubAcceptanceToken(connection.repository, env);
  await activeGithubTrigger(connection, env.HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID.trim(), triggers);

  const { owner, repo } = connection.repository;
  const url = new URL(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, "https://api.github.com");
  let response;
  try {
    response = await request(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2026-03-10" } });
  } catch {
    throw new Error("Could not read the configured GitHub test repository");
  }
  if (!response.ok) await response.body?.cancel();
  assert.ok(response.ok, `GitHub test repository check failed with HTTP ${response.status}`);
  const metadata = await response.json().catch(() => undefined);
  assert.ok(typeof metadata?.full_name === "string" && metadata.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase()
    && !metadata.archived && !metadata.disabled && typeof metadata.default_branch === "string" && metadata.default_branch.length,
  "GitHub test repository must be accessible, enabled, and have a default branch");
  assert.notEqual(metadata.permissions?.push, false, "The GitHub test repository does not grant this identity push access");
}

async function pushAcceptanceCommit(repository, token, marker, request, signal) {
  const url = new URL(`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/contents/${acceptanceFile}`,
    "https://api.github.com");
  const headers = { accept: "application/vnd.github+json", authorization: `Bearer ${token}`,
    "x-github-api-version": "2026-03-10", "content-type": "application/json" };
  const send = async (method, body) => {
    try {
      return await request(url, { method, body, headers, redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    } catch {
      throw new Error(`GitHub acceptance fixture ${method} failed`);
    }
  };
  const current = await send("GET");
  let sha;
  if (current.ok) {
    const file = await current.json().catch(() => undefined);
    assert.ok(file?.type === "file" && typeof file.sha === "string" && commitSha.test(file.sha),
      "GitHub acceptance fixture must be a regular file");
    sha = file.sha;
  } else {
    await current.body?.cancel();
    assert.equal(current.status, 404, "Could not read the GitHub acceptance fixture");
  }
  const written = await send("PUT", JSON.stringify({
    message: marker, content: Buffer.from(marker + "\n").toString("base64"), ...(sha ? { sha } : {}),
  }));
  if (!written.ok) await written.body?.cancel();
  assert.ok(written.ok, `GitHub acceptance commit failed with HTTP ${written.status}`);
  const result = await written.json().catch(() => undefined);
  assert.ok(typeof result?.commit?.sha === "string" && commitSha.test(result.commit.sha),
    "GitHub did not return the acceptance commit SHA");
  return result.commit.sha.toLowerCase();
}

export async function receiveGithubCommit(connection, triggerId, token, {
  signal = AbortSignal.timeout(240_000), triggers = realtimeSubscription(composioTriggers(connection.apiKey)), request = fetch,
} = {}) {
  const marker = `hyperbot acceptance ${randomUUID()}`;
  const closing = new AbortController();
  const match = Promise.withResolvers();
  const failed = Promise.withResolvers();
  // Subscription errors and the timeout can arrive while GitHub is serving the commit.
  void failed.promise.catch(() => {});
  let subscribed = false;
  const abort = () => failed.reject(new Error(subscribed ? "Timed out waiting for the GitHub commit from Composio"
    : "Timed out waiting for the Composio realtime subscription"));
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const wait = (operation) => Promise.race([failed.promise, operation]);
  const filters = { triggerId, triggerSlug: [githubTrigger], connectedAccountId: connection.remoteId,
    authConfigId: connection.authConfigId, userId: connection.userId };
  const operationSignal = AbortSignal.any([signal, closing.signal]);
  try {
    signal.throwIfAborted();
    await wait(triggers.subscribe((event) => {
      const account = event?.metadata?.connectedAccount;
      if (event?.metadata?.id !== triggerId || event.triggerSlug !== githubTrigger
        || event.userId !== connection.userId || account?.userId !== connection.userId
        || account?.id !== connection.remoteId || account?.authConfigId !== connection.authConfigId || account.status !== "ACTIVE") return;
      for (const data of [event.payload, event.originalPayload]) {
        const sha = [data?.commit_sha, data?.id, data?.sha].find((value) => typeof value === "string" && commitSha.test(value));
        if (data?.message === marker && sha) {
          match.resolve({ message: data.message, sha: sha.toLowerCase() });
          return;
        }
      }
    }, filters, () => failed.reject(new Error("Composio rejected the realtime trigger subscription")), operationSignal)
      .catch((cause) => { throw new Error("Could not open the Composio realtime trigger subscription", { cause }); }));
    subscribed = true;
    const sha = await wait(pushAcceptanceCommit(connection.repository, token, marker, request, operationSignal));
    const observed = await wait(match.promise);
    assert.equal(observed.sha, sha, "The Composio event did not identify the GitHub acceptance commit");
    const eventId = `github-commit-${sha}`;
    return {
      id: eventId, type: "composio.trigger.message", timestamp: new Date().toISOString(),
      data: { message: observed.message, commit_sha: observed.sha },
      metadata: { log_id: eventId, trigger_slug: githubTrigger, trigger_id: triggerId, connected_account_id: connection.remoteId,
        auth_config_id: connection.authConfigId, user_id: connection.userId },
    };
  } finally {
    closing.abort();
    signal.removeEventListener("abort", abort);
    await triggers.unsubscribe().catch(() => {});
  }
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
