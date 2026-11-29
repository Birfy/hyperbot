import { existsSync } from "node:fs";
import { verifyLiveGroupSetup } from "../support/live-dependencies.mjs";

if (existsSync(".env")) process.loadEnvFile();

try {
  await verifyLiveGroupSetup();
  console.log("Composio trigger and GitHub test repository verified");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Live group setup check failed");
  process.exitCode = 1;
}
