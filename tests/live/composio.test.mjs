import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { ComposioSdkTransport } from "../../apps/server/dist/composio.js";

if (existsSync(".env")) process.loadEnvFile();

test("the deployed Composio account can read its test repository through a pinned session", { timeout: 45_000 }, async () => {
  const apiKey = process.env.HYPERBOT_COMPOSIO_API_KEY;
  const remoteId = process.env.HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID;
  const userId = process.env.HYPERBOT_COMPOSIO_LIVE_USER_ID;
  const authConfigId = process.env.HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID;
  const repository = process.env.HYPERBOT_COMPOSIO_LIVE_REPO?.match(/^([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+)$/);
  assert.ok(apiKey && remoteId && userId && authConfigId && repository, "Configure the Composio live test account and repository");

  const sdk = new ComposioSdkTransport(apiKey);
  const account = {
    id: "live-demo", toolkit: "github", status: "active", connectedAt: new Date().toISOString(),
    userId, authConfigId, remoteId,
  };

  let active;
  try {
    active = await sdk.isActive(account);
  } catch {
    assert.fail("Composio did not verify the account under this project");
  }
  assert.equal(active, true, "The connected account does not match the test user and auth config");
  let data;
  try {
    data = await sdk.execute(account, "GITHUB_GET_A_REPOSITORY",
      { owner: repository[1], repo: repository[2] }, AbortSignal.timeout(25_000), () => true);
  } catch {
    assert.fail("Composio did not complete the pinned GitHub repository read");
  }
  assert.ok(JSON.stringify(data).toLowerCase().includes(repository[0].toLowerCase()),
    "The read completed without identifying the expected test repository");
});
