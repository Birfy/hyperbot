import { appendFileSync } from "node:fs";
import { missingLiveConfiguration } from "../support/live-dependencies.mjs";

const scenario = process.argv[2];
const missing = missingLiveConfiguration(scenario);
appendFileSync(process.env.GITHUB_OUTPUT, `available=${missing.length === 0}\n`);

if (missing.length) {
  const message = `Skipped ${scenario} live acceptance. Missing configuration: ${missing.join(", ")}.`;
  console.log(message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
}
