import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { KeywordMemories, RecentTurns } from "../../../packages/core/dist/index.js";
import { createApi } from "../../../packages/http/dist/api.js";
import { Store } from "../../../packages/persistence/dist/index.js";
import { FileArtifactStore } from "../../../packages/persistence/dist/artifacts.js";
import { HyperbotClient } from "../../../packages/sdk/dist/index.js";

export const token = "nightly-e2e-api-fixture";

export async function fixture(t, runtime, { publisher, policies, configure, ...options } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-nightly-e2e-"));
  let app;
  t.after(async () => {
    try { await app?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  async function boot() {
    await app?.close();
    const store = new Store(join(directory, "state.sqlite"), undefined, publisher, policies);
    app = createApi({ store, runtime, token, memories: store, logger: false,
      artifacts: new FileArtifactStore(join(directory, "files")), compressor: new RecentTurns(), retriever: new KeywordMemories(),
      ...options, ...configure?.(store) });
    return app.listen({ host: "127.0.0.1", port: 0 });
  }
  const address = await boot();
  return { address, boot, client: new HyperbotClient(address, token) };
}

export async function faultProxy(t, address, faults, observe = () => {}) {
  const server = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url, address);
    observe(incoming.method, target.pathname, outgoing);
    const fault = faults.get(incoming.method + " " + target.pathname)?.shift();
    const upstream = request(target, { method: incoming.method, headers: { ...incoming.headers, host: target.host } }, async (response) => {
      try {
        if (!fault) {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        } else if (fault === "drop-receipt") {
          assert(response.statusCode >= 200 && response.statusCode < 300);
          for await (const _chunk of response) { /* Wait for the committed response. */ }
          outgoing.destroy();
        } else {
          assert.equal(response.statusCode, 200);
          outgoing.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          const marker = Buffer.from(fault.marker);
          let prefix = Buffer.alloc(0);
          for await (const chunk of response) {
            prefix = Buffer.concat([prefix, chunk]);
            const index = prefix.indexOf(marker);
            if (index >= 0) {
              outgoing.end(prefix.subarray(0, index + fault.bytes));
              return;
            }
            assert(prefix.length < 65536, "Expected the cut marker near the beginning of the feed");
          }
          assert.fail("The feed closed before the cut marker");
        }
      } catch (error) {
        outgoing.destroy(error);
      }
    });
    outgoing.on("close", () => upstream.destroy());
    upstream.on("error", (error) => outgoing.destroy(error));
    incoming.pipe(upstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return new HyperbotClient(`http://127.0.0.1:${server.address().port}`, token);
}

export const finish = (client, id, signal = AbortSignal.timeout(8_000)) => client.waitForRun(id, undefined, signal);

export async function pendingAction(client, id, signal = AbortSignal.timeout(6_000)) {
  for (;;) {
    signal.throwIfAborted();
    const [action] = await client.listActions(id);
    if (action) return action;
    await sleep(25, undefined, { signal });
  }
}
