import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { createApi } from "../../apps/server/dist/api.js";
import { ComputerManager } from "../../apps/server/dist/computers.js";
import { DockerComputerBackend } from "../../apps/server/dist/docker-computer.js";
import { Store } from "../../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";

const cli = process.env.HYPERBOT_DOCKER_COMMAND || "docker";
const image = process.env.HYPERBOT_DESKTOP_IMAGE || "hyperbot-desktop:test";
const accessToken = "docker-desktop-test-owner-token";
const runFile = promisify(execFile);
const fixtureUrl = "http://127.0.0.1:8765";
const server = `
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit

class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/favicon.ico":
            self.send_response(404)
            self.end_headers()
            return
        with open("/home/desktop/browser-observed", "a") as output:
            print(self.path, self.headers.get("Cookie", "[empty]"), file=output)
        self.send_response(200)
        if path == "/set":
            self.send_header("Set-Cookie", "fixture=alpha; Max-Age=3600; Path=/; SameSite=Lax")
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"""<!doctype html><title>Hyperbot desktop fixture</title>
          <input id="field" autofocus>
          <script>field.oninput = () => fetch('/typed?value=' + encodeURIComponent(field.value))</script>""")

HTTPServer(("0.0.0.0", 8765), Fixture).serve_forever()
`;

async function docker(...args) {
  return (await runFile(cli, args, { timeout: 12_000 })).stdout.trim();
}

async function eventually(label, condition, timeout = 16_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(200);
  }
  assert.fail(label);
}

function screenshot(response) {
  assert.equal(response.headers.get("content-type"), "image/png");
  return response.arrayBuffer().then((bytes) => {
    const data = Buffer.from(bytes);
    assert.equal(data.readUInt32BE(16), 1024);
    assert.equal(data.readUInt32BE(20), 768);
    return data;
  });
}

test("two real Linux desktops isolate network, input, home and browser login through sleep/wake", { timeout: 150_000 }, async (t) => {
  await docker("image", "inspect", image);
  const store = new Store(":memory:");
  const backend = new DockerComputerBackend(image, cli);
  const names = [];
  const runtime = {
    async execute({ runId, input }) {
      const takeover = input === "Wait for the owner";
      return { protocol: 1, runId, continuation: "desktop-fixture", tools: [{
        interruptId: "desktop_tool", callId: "desktop_tool",
        name: takeover ? "computer_request_takeover" : "computer_input",
        parameters: takeover ? { reason: "Sign in to the test site" } : { type: "move", x: 151, y: 241 },
      }] };
    },
    async resume(runId, _continuation, [result]) { return { protocol: 1, runId, output: result.content }; },
  };
  const app = createApi({
    store, token: accessToken, computers: new ComputerManager(store, backend), memories: store,
    runtime,
    compressor: new RecentTurns(), retriever: new KeywordMemories(),
  });
  t.after(async () => {
    await app.close();
    await Promise.all(names.map(async (name) => {
      await docker("rm", "--force", name).catch(() => {});
      await docker("volume", "rm", `${name}-home`).catch(() => {});
      await docker("network", "rm", `${name}-network`).catch(() => {});
    }));
  });
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), accessToken);
  const alpha = await client.createBot("Alpha", "Operate the first desktop.");
  const beta = await client.createBot("Beta", "Operate the second desktop.");
  const identities = await Promise.all([alpha, beta].map(({ id }) => client.botComputer(id)));
  names.push(...identities.map(({ id }) => `hyperbot-computer-${id}`));
  try {
    await Promise.all([alpha, beta].map(({ id }) => client.wakeComputer(id)));
  } catch (cause) {
    const diagnostics = await Promise.all(names.map((name) => docker("logs", name).catch(({ stderr }) => stderr)));
    throw new Error(`Desktop startup failed: ${diagnostics.join("\n")}`, { cause });
  }
  assert.notEqual(identities[0].id, identities[1].id);
  const [first, second] = names;
  const bothFrames = await Promise.all([alpha, beta].map(async ({ id }) => screenshot(await client.computerFrame(id))));
  assert(bothFrames.every((frame) => frame.length > 2_000));

  async function startFixture(name) {
    await docker("exec", "-d", name, "python3", "-c", server);
    await eventually(`HTTP fixture was unavailable in ${name}`, () => docker("exec", name, "python3", "-c",
      "import socket; socket.create_connection(('127.0.0.1', 8765), timeout=1).close()").then(() => true, () => false), 6000);
  }
  await Promise.all(names.map(startFixture));
  const readLog = (name) => docker("exec", name, "cat", "/home/desktop/browser-observed").catch(() => "");
  async function saw(name, line) {
    try {
      await eventually(`Browser in ${name} did not report ${line}`, async () => (await readLog(name)).split("\n").includes(line));
    } catch (cause) {
      const observed = await readLog(name);
      throw new Error(`Browser in ${name} did not report ${line}. Fixture saw:\n${observed}`, { cause });
    }
  }
  await docker("exec", first, "touch", "/home/desktop/alpha-only");
  await assert.rejects(docker("exec", second, "test", "-e", "/home/desktop/alpha-only"));
  const netA = await docker("inspect", first, "--format", "{{.HostConfig.NetworkMode}}");
  const netB = await docker("inspect", second, "--format", "{{.HostConfig.NetworkMode}}");
  assert.notEqual(netA, netB);
  const alphaAddress = await docker("inspect", first, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}");
  assert.match(alphaAddress, /^\d+\.\d+\.\d+\.\d+$/);
  await assert.rejects(docker("exec", second, "python3", "-c",
    "import sys, urllib.request; urllib.request.urlopen(sys.argv[1], timeout=1)", `http://${alphaAddress}:8765/ping`));

  const [leaseA, leaseB] = await Promise.all([alpha, beta].map(({ id }) => client.takeOverComputer(id)));
  const aInput = (input) => client.sendComputerInput(alpha.id, leaseA.token, input);
  const bInput = (input) => client.sendComputerInput(beta.id, leaseB.token, input);
  const pointer = (name) => docker("exec", name, "xdotool", "getmouselocation", "--shell");
  await aInput({ type: "move", x: 101, y: 203 });
  assert.match(await pointer(first), /^X=101\nY=203/m);
  assert.doesNotMatch(await pointer(second), /^X=101\nY=203/m);
  await assert.rejects(client.sendComputerInput(beta.id, leaseA.token, { type: "move", x: 111, y: 222 }), { status: 409 });

  await aInput({ type: "open_url", url: `${fixtureUrl}/set` });
  await saw(first, "/set [empty]");
  const text = "桌面输入";
  await aInput({ type: "text", text });
  await saw(first, `/typed?value=${encodeURIComponent(text)} fixture=alpha`);
  await bInput({ type: "open_url", url: `${fixtureUrl}/read` });
  await saw(second, "/read [empty]");
  assert(!(await screenshot(await client.computerFrame(alpha.id))).equals(bothFrames[0]));
  await client.returnComputer(alpha.id, leaseA.token);
  await client.returnComputer(beta.id, leaseB.token);
  assert.equal(await docker("exec", first, "xclip", "-out", "-selection", "clipboard"), "");

  await client.setBotTool(alpha.id, "computer_request_takeover", true);
  await client.setBotTool(beta.id, "computer_input", true);
  const runA = await client.createRun(alpha.id, "Wait for the owner", randomUUID());
  let takeover;
  await eventually("The first Bot did not request takeover", async () => {
    takeover = (await client.listActions(runA.id)).find(({ kind }) => kind === "takeover");
    return !!takeover;
  });
  const activeLease = await client.takeOverComputer(alpha.id, { actionId: takeover.id });
  const runB = await client.createRun(beta.id, "Move the pointer", randomUUID());
  assert.equal((await client.waitForRun(runB.id, undefined, AbortSignal.timeout(10_000))).output, "Desktop input sent.");
  assert.match(await pointer(second), /^X=151\nY=241/m);
  assert.doesNotMatch(await pointer(first), /^X=151\nY=241/m);
  assert.equal((await client.cancelRun(runA.id)).state, "cancelled");
  await assert.rejects(client.sendComputerInput(alpha.id, activeLease.token, { type: "move", x: 160, y: 250 }), { status: 409 });

  assert.equal((await client.sleepComputer(alpha.id)).state, "sleeping");
  assert.equal((await client.botComputer(beta.id)).state, "ready");
  assert.equal((await client.wakeComputer(alpha.id)).id, identities[0].id);
  await docker("exec", first, "test", "-f", "/home/desktop/alpha-only");
  await startFixture(first);
  const revivedLease = await client.takeOverComputer(alpha.id);
  await client.sendComputerInput(alpha.id, revivedLease.token, { type: "open_url", url: `${fixtureUrl}/read` });
  await saw(first, "/read fixture=alpha");
  await client.returnComputer(alpha.id, revivedLease.token);
});
