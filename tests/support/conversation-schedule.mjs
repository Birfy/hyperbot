import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeProfile } from "./profiles.mjs";

export async function conversationScheduleProfile(directory, botIds, { clockFile } = {}) {
  const extension = join(directory, "conversation-schedule.mjs");
  const module = new URL("../../packages/automation/dist/index.js", import.meta.url);
  const core = new URL("../../packages/core/dist/index.js", import.meta.url);
  const clockPlugin = clockFile ? `
import { readFileSync } from "node:fs";
import { automationServices } from ${JSON.stringify(core.href)};
const { scheduleRunner, schedulePoller, scheduleDispatch } = automationServices;
plugins.push({ id: "schedule-runner", version: "1", provides: [scheduleRunner], requires: [schedulePoller, scheduleDispatch],
  activate(host) {
    const create = createScheduleRunner(host.require(schedulePoller), host.require(scheduleDispatch));
    let runner;
    host.onDispose(() => runner?.stop());
    host.provide(scheduleRunner, (options) => runner = create({ ...options, interval: 25,
      clock: () => Number(readFileSync(${JSON.stringify(clockFile)}, "utf8")) }));
  },
});` : "";
  await writeFile(extension, `import { conversationSchedulesPlugin, createScheduleRunner } from ${JSON.stringify(module.href)};
const plugins = [conversationSchedulesPlugin(${JSON.stringify({ botIds })})];
${clockPlugin}
export default { apiVersion: 1, id: "schedule-fixture", version: "1", plugins };`);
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
