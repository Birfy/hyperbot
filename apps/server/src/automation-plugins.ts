import { automationServices, type HyperbotPlugin, type ServerExtensionV1 } from "@hyperbot/core";
import { configureScheduleSource } from "./server-extension.js";
import type { Store } from "./store.js";
import { nativeWebhookIngress } from "./webhooks.js";

export function automationPlugins(store: Store, extensions: Pick<ServerExtensionV1, "scheduleSource" | "webhookIngress">) {
  const { scheduleCandidates, schedulePoller, nativeWebhookIngress: nativeIngress, webhookIngress } = automationServices;
  const plugins: HyperbotPlugin[] = [];
  if (store.features.enabled("schedules")) plugins.push(
    { id: "schedule-candidates", version: "1", provides: [scheduleCandidates], activate(host) {
      host.provide(scheduleCandidates, { due: (now) => store.schedules.due(now).map(({ id }) => ({ id })) });
    } },
    { id: "automation-schedule", version: "1", provides: [schedulePoller], requires: [scheduleCandidates], activate(host) {
      const source = host.require(scheduleCandidates);
      host.provide(schedulePoller, configureScheduleSource(extensions, source) ?? source);
    } },
  );
  if (store.features.enabled("webhooks")) plugins.push(
    { id: "webhook-native-verifier", version: "1", provides: [nativeIngress], activate(host) {
      host.provide(nativeIngress, nativeWebhookIngress);
    } },
    { id: "automation-webhook", version: "1", provides: [webhookIngress], requires: [nativeIngress], activate(host) {
      host.provide(webhookIngress, extensions.webhookIngress ?? host.require(nativeIngress));
    } },
  );
  return plugins;
}
