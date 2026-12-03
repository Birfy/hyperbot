import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  composioReadOutcome,
  githubRepositoryReader,
  verifyComposioAgentRun,
} from "./support/composio-agent-run.mjs";

test("the GitHub acceptance routes one scoped read through Agent Core using the dedicated account", { timeout: 55_000 }, async (t) => {
  const configuration = {
    userId: randomUUID(), remoteId: "fixture-account", authConfigId: "fixture-config",
    repository: { owner: "fixture-owner", repo: "fixture-repo" },
  };
  const expectedAccount = {
    toolkit: "github", userId: configuration.userId, remoteId: configuration.remoteId, authConfigId: configuration.authConfigId,
  };
  let reads = 0;
  const transport = {
    async listToolkitTools(toolkit) {
      assert.equal(toolkit, "github");
      return [githubRepositoryReader];
    },
    async isActive(account) {
      return Object.entries(expectedAccount).every(([key, value]) => account[key] === value);
    },
    async loadTool(tool) {
      assert.equal(tool, githubRepositoryReader);
      return {
        toolkit: "github", description: "Read a synthetic repository",
        parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } },
          required: ["owner", "repo"], additionalProperties: false },
      };
    },
    async execute(account, tool, input, signal, authorized) {
      signal.throwIfAborted();
      assert(await this.isActive(account));
      assert.equal(tool, githubRepositoryReader);
      assert.deepEqual(input, configuration.repository);
      assert(authorized());
      reads++;
      return { data: { full_name: "fixture-owner/fixture-repo" } };
    },
  };
  const result = await composioReadOutcome(transport, configuration,
    () => verifyComposioAgentRun(t, { ...configuration, transport }));
  assert.equal(result, "passed");
  assert.equal(reads, 1);
});

test("GitHub acceptance distinguishes unsupported tools, credential blocks and provider failures", async () => {
  const supported = () => Promise.resolve([githubRepositoryReader]);
  const active = () => Promise.resolve(true);
  const verify = () => assert.fail("This setup must not execute a read");
  const unavailable = { listToolkitTools: async () => [], isActive: active };
  assert.equal(await composioReadOutcome(unavailable, {}, verify), "unsupported");
  assert.equal(await composioReadOutcome({ listToolkitTools: supported, isActive: async () => false }, {}, verify), "credential_blocked");

  for (const metadata of [{ status: 401 }, { statusCode: 403 }]) {
    const reject = async () => { throw Object.assign(new Error("private provider response"), metadata); };
    assert.equal(await composioReadOutcome({ listToolkitTools: reject, isActive: active }, {}, verify), "credential_blocked");
    assert.equal(await composioReadOutcome({ listToolkitTools: supported, isActive: active }, {}, reject), "credential_blocked");
  }
  const overloaded = async () => { throw Object.assign(new Error("private retry payload"), { status: 429 }); };
  assert.equal(await composioReadOutcome({ listToolkitTools: supported, isActive: active }, {}, overloaded), "failed");
});
