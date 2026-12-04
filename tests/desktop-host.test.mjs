import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { writeProfile } from "./support/profiles.mjs";
import { fileURLToPath } from "node:url";
import { createDesktopHost } from "../packages/computer/dist/desktop-host.js";
import { DesktopExportError } from "../packages/computer-protocol/dist/index.js";
import { RemoteComputerBackend } from "../packages/computer/dist/remote-computer.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { start, stop } from "./support/process.mjs";

const token = "desktop-fixture-host-credential";
const apiToken = "desktop-fixture-public-credential";
const workerToken = "desktop-fixture-agent-credential";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=", "base64");

function fixtureBackend() {
  const running = new Set();
  const inputs = [];
  const staged = new Map();
  const starts = [];
  return {
    width: 1024, height: 768, inputs, starts, staged,
    async running() { return [...running]; },
    async start(id) { starts.push(id); running.add(id); },
    async stop(id) { running.delete(id); },
    async snapshot(id) { assert(running.has(id)); return png; },
    async readWindow(id, application) { assert(running.has(id)); return application === "Oversized" ? "characters".repeat(10_000) : `Window: ${application ?? "active"}`; },
    async runShell(id, query) { assert(running.has(id)); return JSON.stringify(query); },
    async browser(id, command) { assert(running.has(id)); return JSON.stringify(command); },
    async input(id, action) { assert(running.has(id)); inputs.push(action); },
    async clearClipboard(id) { assert(running.has(id)); },
    async exportFile(id, path) {
      assert(running.has(id));
      if (path === "Downloads/missing.txt") throw new DesktopExportError("computer_file_unavailable", 66);
      if (path === "Downloads/pending.txt") throw new DesktopExportError("computer_export_timeout", 124);
      assert.equal(path, "Downloads/report.bin");
      return Buffer.from([0, 127, 128, 255]);
    },
    async stageArtifact(id, runId, artifact, bytes) {
      assert(running.has(id));
      staged.set(artifact.id, Buffer.from(bytes));
      return `/tmp/hyperbot-inputs/${runId}/${artifact.id}/${artifact.name}`;
    },
  };
}

async function listen(socket, backend, providerRevision) {
  const app = createDesktopHost(backend, token, 2, providerRevision);
  await app.listen({ path: socket });
  await chmod(socket, 0o600);
  return app;
}

function post(socket, path, headers, body) {
  return new Promise((resolve, reject) => {
    const query = request({ socketPath: socket, path, method: "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers,
    } }, (reply) => {
      reply.resume();
      reply.once("end", () => resolve(reply.statusCode));
      reply.once("error", reject);
    });
    query.once("error", reject);
    query.end(body);
  });
}

test("the private desktop protocol authenticates and bounds transfers and serializes operations per computer", async (t) => {
  const dir = await mkdtemp("/tmp/hb-desktop-wire-");
  const socket = join(dir, "host.sock");
  const backend = fixtureBackend();
  const host = await listen(socket, backend);
  t.after(async () => {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  });
  const remote = new RemoteComputerBackend(socket, token);
  assert.equal(remote.browserAvailable, false);
  const id = randomUUID();
  const move = { type: "move", x: 10, y: 20 };
  const endpoint = `/v1/desktops/${id}/input`;
  const windowEndpoint = `/v1/desktops/${id}/window`;
  const browserEndpoint = `/v1/desktops/${id}/browser`;
  assert.equal(await post(socket, endpoint, { authorization: `Bearer ${apiToken}` }, JSON.stringify(move)), 401);
  assert.equal(await post(socket, endpoint, { authorization: `Bearer ${token}` }, JSON.stringify(move)), 409);
  assert.equal(await post(socket, windowEndpoint, { authorization: `Bearer ${apiToken}` }, '{"application":null}'), 401);
  assert.equal(await post(socket, windowEndpoint, { authorization: `Bearer ${token}` }, '{"application":null}'), 409);
  assert.equal(await post(socket, browserEndpoint, { authorization: `Bearer ${apiToken}` }, '{"operation":"tabs"}'), 401);
  assert.equal(await post(socket, browserEndpoint, { authorization: `Bearer ${token}` }, '{"operation":"tabs"}'), 409);
  assert.deepEqual(backend.inputs, []);
  assert.deepEqual(await remote.running(), []);
  assert.equal(remote.browserAvailable, true);
  await remote.start(id);
  assert.deepEqual(await remote.snapshot(id), png);
  assert.equal(await remote.readWindow(id, null), "Window: active");
  assert.equal(await remote.readWindow(id, "Review"), "Window: Review");
  await assert.rejects(remote.readWindow(id, "bad\ntitle"), /operation failed/);
  await assert.rejects(remote.readWindow(id, "Oversized"), /operation failed/);
  assert.equal(remote.shellAvailable, true);
  const query = { runId: randomUUID(), command: "pwd" };
  assert.deepEqual(JSON.parse(await remote.runShell(id, query)), query);
  await assert.rejects(remote.runShell(id, { ...query, runId: "../other" }), /operation failed/);
  await assert.rejects(remote.runShell(id, { ...query, command: "   " }), /operation failed/);
  await assert.rejects(remote.runShell(id, { ...query, command: "x".repeat(16_385) }), /operation failed/);
  backend.shellAvailable = false;
  await remote.running();
  assert.equal(remote.shellAvailable, false);
  await assert.rejects(remote.runShell(id, query), /operation failed/);
  assert.deepEqual(JSON.parse(await remote.browser(id, { operation: "tabs" })), { operation: "tabs" });
  await assert.rejects(remote.browser(id, { operation: "open", url: "file:///tmp/fixture" }), /operation failed/);
  await assert.rejects(remote.browser(id, { operation: "shutdown" }), /operation failed/);
  backend.browserAvailable = false;
  await remote.running();
  assert.equal(remote.browserAvailable, false);
  await assert.rejects(remote.browser(id, { operation: "tabs" }), /operation failed/);
  await assert.rejects(remote.exportFile(id, "Downloads/missing.txt"), { code: "computer_file_unavailable" });
  await assert.rejects(remote.exportFile(id, "Downloads/pending.txt"), { code: "computer_export_timeout" });
  assert.deepEqual(await remote.exportFile(id, "Downloads/report.bin"), Buffer.from([0, 127, 128, 255]));
  await assert.rejects(remote.exportFile(id, "Downloads/../private-file"), /operation failed/);
  const runId = randomUUID();
  const file = { id: randomUUID(), name: "Briefing.pdf" };
  const contents = Buffer.from([0, 128, 255]);
  assert.equal(await remote.stageArtifact(id, runId, file, contents), `/tmp/hyperbot-inputs/${runId}/${file.id}/${file.name}`);
  assert.deepEqual(backend.staged.get(file.id), contents);
  const empty = { id: randomUUID(), name: "empty.txt" };
  await remote.stageArtifact(id, runId, empty, Buffer.alloc(0));
  assert.deepEqual(backend.staged.get(empty.id), Buffer.alloc(0));
  await assert.rejects(remote.input(id, { type: "click", x: 1024, y: 20 }), /operation failed/);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalInput = backend.input;
  backend.input = async (computer, action) => {
    await originalInput(computer, action);
    if (action.x === move.x) {
      entered.resolve();
      await release.promise;
    }
  };
  const first = remote.input(id, move);
  await entered.promise;
  const second = remote.input(id, { type: "move", x: 30, y: 40 });
  try {
    const other = randomUUID();
    await remote.start(other);
    await assert.rejects(remote.start(randomUUID()), /Desktop host capacity reached/);
    await remote.input(other, { type: "move", x: 31, y: 41 });
    assert.deepEqual(backend.inputs.map(({ x }) => x), [10, 31]);
  } finally { release.resolve(); }
  await Promise.all([first, second]);
  assert.deepEqual(backend.inputs.map(({ x }) => x), [10, 31, 30]);
});

test("the base reattaches to the same computer after a private host generation restarts", async (t) => {
  const directory = await mkdtemp("/tmp/hb-desktop-reconnect-");
  const socket = join(directory, "host.sock");
  const engine = fixtureBackend();
  let desktop = await listen(socket, engine);
  const probe = new RemoteComputerBackend(socket, token);
  await probe.running();
  const revision = probe.checkpointRevision();
  assert.match(revision, /^[a-f0-9]{64}$/);
  let base;
  t.after(async () => {
    if (base) await stop(base.child);
    await desktop.close();
    await rm(directory, { recursive: true, force: true });
  });
  base = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_DB: ":memory:", HYPERBOT_PORT: "0", HYPERBOT_API_TOKEN: apiToken, HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_DESKTOP_SOCKET: socket, HYPERBOT_DESKTOP_TOKEN: token, HYPERBOT_DESKTOP_IMAGE: "", HYPERBOT_DOCKER_COMMAND: "/no/docker",
  }, "Hyperbot API listening at ");
  const client = new HyperbotClient(base.address, apiToken);
  const bot = await client.createBot("Remote", "Owns one remote desktop");
  const identity = await client.wakeComputer(bot.id);
  const lease = await client.takeOverComputer(bot.id);
  const move = { type: "move", x: 10, y: 20 };
  await client.sendComputerInput(bot.id, lease.token, move);
  await desktop.close();
  assert.equal((await client.getBot(bot.id)).name, "Remote");
  desktop = await listen(socket, engine);
  await probe.running();
  assert.equal(probe.checkpointRevision(), revision);
  await assert.rejects(client.sendComputerInput(bot.id, lease.token, move), { status: 503 });
  assert.deepEqual(engine.inputs, [move]);
  assert.equal((await client.wakeComputer(bot.id)).id, identity.id);
  assert.deepEqual(engine.starts, [identity.id]);
  await assert.rejects(client.sendComputerInput(bot.id, lease.token, move), { status: 409 });
  const next = await client.takeOverComputer(bot.id);
  await client.sendComputerInput(bot.id, next.token, { ...move, x: 11 });
  assert.deepEqual(engine.inputs.map(({ x }) => x), [10, 11]);
  await desktop.close();
  desktop = await listen(socket, fixtureBackend(), "replacement-backend@2");
  await probe.running();
  assert.notEqual(probe.checkpointRevision(), revision);
});

test("the desktop host preserves a non-socket path and prevents a second listener", async (t) => {
  const dir = await mkdtemp("/tmp/hb-desktop-lock-");
  const socket = join(dir, "host.sock");
  let host;
  t.after(async () => {
    if (host) await stop(host.child);
    await rm(dir, { recursive: true, force: true });
  });
  const launch = async () => start(t, process.execPath, "apps/server/dist/desktop-main.js", {
    HYPERBOT_DESKTOP_SOCKET: socket, HYPERBOT_DESKTOP_TOKEN: token, HYPERBOT_DESKTOP_IMAGE: "",
    HYPERBOT_PROFILE: await writeProfile(dir, [fileURLToPath(new URL("./support/desktop-extension.mjs", import.meta.url))]),
    HYPERBOT_DOCKER_COMMAND: "/no/docker",
  }, "Hyperbot desktop host listening at ", { expectedAddress: socket });
  await writeFile(socket, "existing file");
  await assert.rejects(launch(), /socket path is already occupied/);
  assert.equal(await readFile(socket, "utf8"), "existing file");
  await rm(socket);
  host = await launch();
  await assert.rejects(launch(), /Another Hyperbot desktop host is using this socket/);
  assert.equal(host.child.exitCode, null);
  const remote = new RemoteComputerBackend(socket, token);
  const computer = randomUUID();
  await remote.start(computer);
  assert.deepEqual(await remote.running(), [computer]);
  assert.deepEqual(await remote.snapshot(computer), png);
});
