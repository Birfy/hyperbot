import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";

export default {
  apiVersion: 1,
  id: "integration-fixture",
  version: "2",
  identity: {
    resolve({ authorization }) {
      if (authorization === "Bearer extended-owner") return process.env.HYPERBOT_TEST_OWNER_CREDENTIAL;
      if (authorization === "Bearer extended-restricted") return process.env.HYPERBOT_TEST_RESTRICTED_CREDENTIAL;
      if (authorization === "Bearer invalid-admin-alias") return process.env.HYPERBOT_API_TOKEN;
      return undefined;
    },
  },
  authorization: {
    allows({ appId, userId }, scope) {
      return appId !== process.env.HYPERBOT_TEST_RESTRICTED_APP || userId !== process.env.HYPERBOT_TEST_USER || scope !== "groups";
    },
  },
  messageRouter: {
    route({ text, mentionedBotIds, memberBotIds }) {
      if (text === "Route via extension") return memberBotIds.slice(0, 1);
      if (text === "Try to route outside the group") return ["outside"];
      return mentionedBotIds;
    },
  },
  handoffPolicy: {
    allows({ toBotId }) { return toBotId !== process.env.HYPERBOT_TEST_DENIED_HANDOFF; },
  },
  contextCompressor: {
    id: "custom-summary",
    version: "2",
    compact: (history) => [{ kind: "summary", sourceIds: [history.at(-1).id], text: "History selected by the extension." }],
  },
  memoryRetriever: {
    retrieve: (_input, candidates) => candidates.filter(({ tags }) => tags.includes("extension-fixture")).map(({ text }) => text),
  },
  localTools: {
    definitions: () => [],
    execute() { throw new Error("No local tool is registered in the fixture"); },
  },
  toolProviders: [{
    definitions: () => [{ name: "read_fixture", version: "2", description: "Read a fixture value.", effect: "read",
      parameters: { type: "object", properties: {}, additionalProperties: false } }],
    async execute() { return { content: "output from extension tool" }; },
  }],
  scheduleSource: (native) => ({
    due(now) {
      if (!existsSync(process.env.HYPERBOT_TEST_SCHEDULE_ENABLED)) return [];
      const due = native.due(now);
      return [...due, ...due];
    },
  }),
  webhookIngress: {
    verify({ secret, body, eventId, timestamp, signature }) {
      if (!/^\d{1,12}$/.test(timestamp ?? "") || !/^v2=[a-f0-9]{64}$/.test(signature ?? "")) return false;
      if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
      const expected = createHmac("sha256", secret).update(`fixture\n${timestamp}\n${eventId}\n`).update(body).digest();
      return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"));
    },
  },
  resultPublisher: {
    id: "custom-publisher",
    version: "2",
    publish: (_publication, commit) => commit(),
  },
};
