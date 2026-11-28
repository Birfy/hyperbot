import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { ComposioSdkTransport } from "../../apps/server/dist/composio.js";
import { verifyComposioAgentRun } from "../support/composio-agent-run.mjs";

if (existsSync(".env")) process.loadEnvFile();

test("Agent Core reads the configured GitHub repository through the live Composio account", { timeout: 125_000 }, async (t) => {
  const apiKey = process.env.HYPERBOT_COMPOSIO_API_KEY?.trim();
  const remoteId = process.env.HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID?.trim();
  const userId = process.env.HYPERBOT_COMPOSIO_LIVE_USER_ID?.trim();
  const authConfigId = process.env.HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID?.trim();
  const repository = process.env.HYPERBOT_COMPOSIO_LIVE_REPO?.trim().match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/);
  assert.ok(apiKey && remoteId && userId && authConfigId && repository, "Configure the Composio live test account and repository");
  await verifyComposioAgentRun(t, {
    transport: new ComposioSdkTransport(apiKey), userId, remoteId, authConfigId,
    repository: { owner: repository[1], repo: repository[2] },
  });
});
