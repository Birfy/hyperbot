import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { accessServices, agentServices, groupServices } from "../../packages/core/dist/index.js";

function servicePlugin(id, service, provider) {
  return { id, version: "2", provides: [service], activate(host) { host.provide(service, provider); } };
}

export default {
  apiVersion: 1,
  id: "integration-fixture",
  version: "2",
  plugins: [
    servicePlugin("agent-context", agentServices.context, {
      id: "custom-summary",
      version: "2",
      compact: (history) => [{ kind: "summary", sourceIds: [history.at(-1).id], text: "History selected by the extension." }],
    }),
    servicePlugin("bot-memory-recall", agentServices.memoryRecall, {
      implementation: { id: "integration-fixture", version: "2" },
      retrieve: (_input, candidates) => candidates.filter(({ tags }) => tags.includes("extension-fixture")).map(({ text }) => text),
    }),
    servicePlugin("test-identity", accessServices.identity, {
      resolve({ authorization }) {
        if (authorization === "Bearer extended-owner") return process.env.HYPERBOT_TEST_OWNER_CREDENTIAL;
        if (authorization === "Bearer extended-restricted") return process.env.HYPERBOT_TEST_RESTRICTED_CREDENTIAL;
        if (authorization === "Bearer invalid-admin-alias") return process.env.HYPERBOT_API_TOKEN;
        return undefined;
      },
    }),
    servicePlugin("test-authorization", accessServices.authorization, {
      allows({ appId, userId }, scope) {
        return appId !== process.env.HYPERBOT_TEST_RESTRICTED_APP || userId !== process.env.HYPERBOT_TEST_USER || scope !== "groups";
      },
    }),
    servicePlugin("test-group-router", groupServices.router, {
      route({ text, mentionedBotIds, memberBotIds }) {
        if (text === "Route via extension") return memberBotIds.slice(0, 1);
        if (text === "Try to route outside the group") return ["outside"];
        return mentionedBotIds;
      },
    }),
    servicePlugin("test-handoff-policy", groupServices.handoff, {
      allows({ toBotId }) { return toBotId !== process.env.HYPERBOT_TEST_DENIED_HANDOFF; },
    }),
    servicePlugin("test-group-delivery", groupServices.publisher, {
      id: "custom-publisher",
      version: "2",
      publish: (_publication, commit) => commit(),
    }),
    {
      id: "automation-schedule", version: "1", provides: [{ id: "schedule-poller" }], requires: [{ id: "schedule-candidates" }],
      activate(host) {
        const native = host.require({ id: "schedule-candidates" });
        host.provide({ id: "schedule-poller" }, { async due(now, signal) {
          signal.throwIfAborted();
          if (!existsSync(process.env.HYPERBOT_TEST_SCHEDULE_ENABLED)) return [];
          const due = native.due(now);
          return [...due, ...due];
        } });
      },
    }, {
      id: "automation-webhook", version: "1", provides: [{ id: "webhook-ingress" }],
      activate(host) {
        host.provide({ id: "webhook-ingress" }, { verify({ secret, body, eventId, timestamp, signature }) {
          if (!/^\d{1,12}$/.test(timestamp ?? "") || !/^v2=[0-9a-f]{64}$/.test(signature ?? "")) return false;
          if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
          const expected = createHmac("sha256", secret).update(`fixture\n${timestamp}\n${eventId}\n`).update(body).digest();
          return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
        } });
      },
    },
  ],
};
