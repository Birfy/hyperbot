import assert from "node:assert/strict";
import test from "node:test";
import { githubRepositoryReader, verifyComposioAgentRun } from "./support/composio-agent-run.mjs";

test("the Composio smoke scenario reads through Agent Core and respects app scope and grant revocation",
  { timeout: 55_000 }, async (t) => {
    const userId = "example-composio-user";
    const remoteId = "ca_fixture";
    const authConfigId = "ac_fixture";
    const repository = { owner: "hyperbot-fixture", repo: "agent-check" };
    let reads = 0;
    const transport = {
      async isActive(account) {
        return account.userId === userId && account.authConfigId === authConfigId
          && account.remoteId === remoteId && account.toolkit === "github";
      },
      async loadTool(slug) {
        assert.equal(slug, githubRepositoryReader);
        return { toolkit: "github", description: "Read the configured GitHub repository", parameters: {
          type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } },
          required: ["owner", "repo"], additionalProperties: false,
        } };
      },
      async execute(account, slug, input, signal, stillAuthorized) {
        assert.equal(slug, githubRepositoryReader);
        assert.equal(await this.isActive(account), true);
        assert.equal(stillAuthorized(), true);
        assert.equal(signal.aborted, false);
        assert.deepEqual(input, repository);
        reads += 1;
        return { data: { full_name: `${repository.owner}/${repository.repo}` } };
      },
    };
    await verifyComposioAgentRun(t, { transport, repository, userId, remoteId, authConfigId });
    assert.equal(reads, 1);
  });
