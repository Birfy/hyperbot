import { automationServices } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import { nativeWebhookIngress } from "./webhook.js";

export { startSchedulePolling } from "./polling.js";
export { conversationSchedulesPlugin } from "./conversation-schedules.js";
export { isWebhookEventId, nativeWebhookIngress, verifyWebhook } from "./webhook.js";

export function automationPlugins({ schedules, webhooks }: {
  schedules?: boolean;
  webhooks?: boolean;
}): HyperbotPlugin[] {
  const { scheduleCandidates, schedulePoller, nativeWebhookIngress: nativeIngress, webhookIngress } = automationServices;
  const plugins: HyperbotPlugin[] = [];
  if (schedules) plugins.push(
    { id: "automation-schedule", version: "1", provides: [schedulePoller], requires: [scheduleCandidates], activate(host) {
      host.provide(schedulePoller, host.require(scheduleCandidates));
    } },
  );
  if (webhooks) plugins.push(
    { id: "webhook-native-verifier", version: "1", provides: [nativeIngress], activate(host) {
      host.provide(nativeIngress, nativeWebhookIngress);
    } },
    { id: "automation-webhook", version: "1", provides: [webhookIngress], requires: [nativeIngress], activate(host) {
      host.provide(webhookIngress, host.require(nativeIngress));
    } },
  );
  return plugins;
}
