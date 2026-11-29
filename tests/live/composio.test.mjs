import { existsSync } from "node:fs";
import test from "node:test";
import { ComposioSdkTransport } from "../../packages/composio/dist/index.js";
import { verifyComposioAgentRun } from "../support/composio-agent-run.mjs";
import { composioSettings } from "../support/live-dependencies.mjs";

if (existsSync(".env")) process.loadEnvFile();

test("Agent Core reads the configured GitHub repository through the live Composio account", { timeout: 125_000 }, async (t) => {
  const { apiKey, ...configuration } = composioSettings();
  await verifyComposioAgentRun(t, { ...configuration, transport: new ComposioSdkTransport(apiKey) });
});
