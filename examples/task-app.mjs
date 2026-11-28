import { randomUUID } from "node:crypto";
import { HyperbotClient } from "../packages/sdk/dist/index.js";

const input = process.argv.slice(2).join(" ");
const token = process.env.HYPERBOT_TASK_CREDENTIAL || process.env.HYPERBOT_API_TOKEN;
if (!input || !token) {
  console.error("Set HYPERBOT_TASK_CREDENTIAL or HYPERBOT_API_TOKEN and pass the task on the command line.");
  process.exit(1);
}

const client = new HyperbotClient(process.env.HYPERBOT_API_URL ?? "http://127.0.0.1:8701", token);
const bots = await client.listBots();
const bot = bots[0] ?? await client.createBot("助手", "你是用户的任务助手。按要求完成任务，给出清晰的结果。");
const run = await client.createRun(bot.id, input, randomUUID());
const result = await client.waitForRun(run.id, (event) => {
  if (event.type === "run.state_changed") console.error(event.state, event.runId);
}, AbortSignal.timeout(110_000));

if (result.state === "succeeded") console.log(result.output);
else {
  console.error(result.error ?? result.state);
  process.exitCode = 1;
}
