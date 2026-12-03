import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";
import { ComposioSdkTransport } from "../../packages/composio/dist/index.js";
import { composioReadOutcome, verifyComposioAgentRun } from "../support/composio-agent-run.mjs";
import { composioSettings, missingLiveConfiguration } from "../support/live-dependencies.mjs";

if (existsSync(".env")) process.loadEnvFile();

test("Agent Core reads the configured GitHub repository through the live Composio account", { timeout: 125_000 }, async (t) => {
  const missing = missingLiveConfiguration("composio");
  let outcome = "credential_blocked";
  if (!missing.length) {
    try {
      const { apiKey, ...configuration } = composioSettings();
      const transport = new ComposioSdkTransport(apiKey);
      outcome = await composioReadOutcome(transport, configuration,
        () => verifyComposioAgentRun(t, { ...configuration, transport }));
    } catch {
      outcome = "failed";
    }
  }
  const path = process.env.HYPERBOT_COMPOSIO_ACCEPTANCE_RESULT;
  if (path) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, outcome + "\n");
  }
  if (missing.length) t.skip("Composio test account configuration is unavailable");
  else if (outcome !== "passed") throw new Error(`Composio GitHub read acceptance: ${outcome}`);
});
