import { appendFileSync } from "node:fs";

const remoteId = "ca_fixture";
const version = process.env.HYPERBOT_TEST_CONNECTOR_VERSION;

const connector = { id: "connector-transport" };
const transport = {
  async link(_userId, _configId, callbackUrl) {
    const url = new URL("https://fixture.example/approve");
    url.searchParams.set("callback", callbackUrl);
    return { remoteId, url: url.href };
  },
  async isActive(account) {
    return account.userId === "local-owner" && account.toolkit === "github"
      && account.authConfigId === "ac_fixture" && account.remoteId === remoteId;
  },
  async disableAccount() {},
  async loadTool() {
    return { toolkit: "github", description: "Write a fixture issue", parameters: {
      type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false,
    } };
  },
  async execute(account, tool, input, signal, stillAuthorized) {
    signal.throwIfAborted();
    if (!stillAuthorized() || account.remoteId !== remoteId) throw new Error("Unexpected test account");
    appendFileSync(process.env.HYPERBOT_TEST_CONNECTOR_CALLS, JSON.stringify({ version, tool, input }) + "\n");
    return `Fixture transport ${version} completed.`;
  },
  async createTrigger() { return "ti_fixture"; },
  async disableTrigger() {},
  async verifyEvent() { return undefined; },
};
export default { apiVersion: 1, id: "fixture-connector-module", version: "1", plugins: [{
  id: "connector-composio", version, provides: [connector],
  activate(host) { host.provide(connector, transport); },
}] };
