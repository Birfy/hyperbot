import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeProfile } from "./profiles.mjs";

export async function conversationScheduleProfile(directory, botIds) {
  const extension = join(directory, "conversation-schedule.mjs");
  const module = new URL("../../packages/automation/dist/index.js", import.meta.url);
  await writeFile(extension, `import { conversationSchedulesPlugin } from ${JSON.stringify(module.href)};
export default { apiVersion: 1, id: "schedule-fixture", version: "1", plugins: [conversationSchedulesPlugin(${JSON.stringify({ botIds })})] };`);
  return writeProfile(directory, [extension]);
}

export async function waitForScheduleApproval(client, runId, timeout = 10_000) {
  const signal = AbortSignal.timeout(timeout);
  for (;;) {
    const [approval] = await client.listActions(runId);
    if (approval) return approval;
    await sleep(25, undefined, { signal });
  }
}
