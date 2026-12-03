import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { recordedContext } from "../support/browser-recording.mjs";
import { createDesktopTestApi } from "../support/computer-lifecycle.mjs";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { createBackup, restoreBackup } from "../../packages/persistence/dist/backup.js";
import { ComputerManager } from "../../packages/execution/dist/computers.js";
import { Sqlite } from "../../packages/persistence/dist/database.js";
import { DockerDesktopArchives } from "../../packages/computer/dist/desktop-archives.js";
import { RemoteComputerBackend } from "../../packages/computer/dist/remote-computer.js";
import { ComposioProvider, readConnectorPolicy } from "../../packages/composio/dist/gateway.js";
import { ComposioSdkTransport } from "../../packages/composio/dist/index.js";
import { WorkerRuntime } from "../../packages/agent-core/dist/index.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { FileArtifactStore } from "../../packages/persistence/dist/artifacts.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply } from "../support/openai.mjs";
import { activeGithubTrigger, composioSettings, forwardDeepSeek, githubAcceptanceToken, deepSeekSettings,
  receiveGithubCommit } from "../support/live-dependencies.mjs";
import { start } from "../support/process.mjs";
import { distribution, writePerformanceReport } from "../support/performance.mjs";

const cli = process.env.HYPERBOT_DOCKER_COMMAND || "docker";
const image = process.env.HYPERBOT_DESKTOP_IMAGE || "hyperbot-desktop:test";
const accessToken = "docker-desktop-test-owner-token";
const runFile = promisify(execFile);
const fixtureUrl = "http://127.0.0.1:8765";
const liveBriefing = process.env.HYPERBOT_LIVE_GROUP_ACCEPTANCE === "1";
const liveConnectorRead = process.env.HYPERBOT_LIVE_GROUP_CONNECTOR_READ === "1";
if (liveBriefing && liveConnectorRead) throw new Error("Select either the GitHub commit test or the read-only group test");
const liveModel = liveBriefing || liveConnectorRead || process.env.HYPERBOT_LIVE_GROUP_MODEL === "1";
const groupReportName = liveBriefing ? "live-group" : liveConnectorRead ? "model-connector-read-group"
  : liveModel ? "model-group" : "desktop-group-fixture";
if (liveModel && existsSync(".env")) process.loadEnvFile();
const githubEnvironment = { HYPERBOT_GITHUB_ACCEPTANCE_TOKEN: process.env.HYPERBOT_GITHUB_ACCEPTANCE_TOKEN,
  GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY };
delete process.env.HYPERBOT_GITHUB_ACCEPTANCE_TOKEN;
const server = `
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path
        downloads = {"/download": "report.bin", "/scheduled-download": "scheduled-report.bin", "/webhook-download": "webhook-report.bin"}
        if path in downloads:
            data = bytes(range(256)) * 513
            filename = downloads[path]
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if path == "/favicon.ico":
            self.send_response(404)
            self.end_headers()
            return
        cookie = self.headers.get("Cookie", "[empty]")
        with open("/home/desktop/browser-observed", "a") as output:
            print(path if path == "/review-sign-in" else self.path, cookie, file=output)
        if path == "/review-sign-in":
            if parse_qs(url.query).get("code") != ["fixture-review-code"]:
                self.send_error(403)
                return
            self.send_response(303)
            self.send_header("Set-Cookie", "fixture_review=granted; Max-Age=3600; Path=/; SameSite=Lax")
            self.send_header("Location", "/review")
            self.end_headers()
            return
        if path == "/review":
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            if "fixture_review=granted" in cookie:
                self.wfile.write(b"""<!doctype html><title>Reviewed report</title><h1>Authenticated report</h1>
                    <form action="/review-confirmation"><label>Review note <input name="note"></label><button>Confirm review</button></form>""")
            else:
                self.wfile.write(b"""<!doctype html><title>Report sign-in</title><h1>Enter the fixture code</h1>
                    <form action="/review-sign-in"><label>Code <input name="code" autofocus></label><button>Sign in</button></form>""")
            return
        self.send_response(200)
        if path in ("/set", "/set-beta"):
            identity = "alpha" if path == "/set" else "beta"
            self.send_header("Set-Cookie", f"fixture={identity}; Max-Age=3600; Path=/; SameSite=Lax")
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"""<!doctype html><title>Hyperbot desktop fixture</title>
          <input id="field" autofocus>
          <script>field.oninput = () => fetch('/typed?value=' + encodeURIComponent(field.value))</script>""")

HTTPServer(("0.0.0.0", 8765), Fixture).serve_forever()
`;

async function docker(...args) {
  return (await runFile(cli, args, { timeout: 12_000,
    env: { ...process.env, HYPERBOT_MODEL_KEY: "", HYPERBOT_COMPOSIO_API_KEY: "" },
  })).stdout.trim();
}

async function desktopHost(t, socket, token) {
  return start(t, process.execPath, "apps/server/dist/desktop-main.js", {
    HYPERBOT_DESKTOP_SOCKET: socket, HYPERBOT_DESKTOP_TOKEN: token, HYPERBOT_DESKTOP_IMAGE: image, HYPERBOT_DOCKER_COMMAND: cli,
    HYPERBOT_MODEL_KEY: "", HYPERBOT_COMPOSIO_API_KEY: "",
  }, "Hyperbot desktop host listening at ", { expectedAddress: socket });
}

async function eventually(label, condition, timeout = 16_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(200);
  }
  assert.fail(label);
}

async function startFixture(name) {
  await docker("exec", "-d", name, "python3", "-c", server);
  await eventually(`HTTP fixture was unavailable in ${name}`, () => docker("exec", name, "python3", "-c",
    "import socket; socket.create_connection(('127.0.0.1', 8765), timeout=1).close()").then(() => true, () => false), 6000);
}

async function cleanDesktop(name) {
  await docker("rm", "--force", name).catch(() => {});
  await docker("volume", "rm", `${name}-home`).catch(() => {});
  await docker("network", "rm", `${name}-network`).catch(() => {});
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

function desktopDiagnostics(t, name) {
  let stage = "setup";
  const runs = [];
  t.after(() => writePerformanceReport(`test-results/diagnostics/${name}.json`, { stage, runs }));
  return {
    stage(value) { stage = value; },
    observe(store) { store.observeRuns((run) => runs.push(run)); },
  };
}

test("HX-55 SDK and Chromium share the real desktop lease lifecycle", { timeout: 100_000 }, async (t) => {
  const { chromium } = await import("../../apps/chat/node_modules/playwright/index.mjs");
  const { createChatApp } = await import("../../apps/chat/dist/server.js");
  await docker("image", "inspect", image);
  const directory = await mkdtemp("/tmp/hb-desktop-chat-");
  const store = new Store(join(directory, "state.sqlite"));
  const socket = join(directory, "host.sock");
  const desktopToken = randomBytes(32).toString("hex");
  let api, chat, browser, container, recording;
  t.after(async () => {
    try { await recording?.close(); } finally { await browser?.close(); }
    await chat?.close();
    await api?.close();
    if (container) await cleanDesktop(container);
    await rm(directory, { recursive: true, force: true });
  });
  await desktopHost(t, socket, desktopToken);
  const resumed = [];
  const runtime = {
    async execute({ runId }) {
      return { protocol: 1, runId, continuation: "desktop-browser-takeover", tools: [{
        interruptId: "takeover", callId: "takeover", name: "computer_request_takeover", parameters: { reason: "Open the review form" },
      }] };
    },
    async resume(runId) {
      resumed.push(runId);
      return { protocol: 1, runId, output: "Desktop returned to the Bot." };
    },
  };
  api = await createDesktopTestApi({
    store, token: accessToken, computers: new ComputerManager(store, new RemoteComputerBackend(socket, desktopToken)),
    memories: store, runtime, compressor: new RecentTurns(), retriever: new KeywordMemories(),
  });
  const address = await api.listen({ host: "127.0.0.1", port: 0 });
  const client = new HyperbotClient(address, accessToken);
  const bot = await client.createBot("Desktop reviewer", "Request human input for the review.");
  await client.setBotTool(bot.id, "computer_request_takeover", true);
  container = `hyperbot-computer-${(await client.botComputer(bot.id)).id}`;
  assert.equal((await client.wakeComputer(bot.id)).state, "ready");
  await startFixture(container);

  const accessKey = randomUUID();
  chat = createChatApp({ baseUrl: address, credential: accessToken, accessKey });
  browser = await chromium.launch({ executablePath: process.env.HYPERBOT_BROWSER_PATH || undefined, headless: true });
  recording = await recordedContext(browser, "HX-55");
  const page = await recording.context.newPage();
  await page.goto(await chat.listen({ host: "127.0.0.1", port: 0 }));
  await page.getByLabel("Access key").fill(accessKey);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: bot.name, exact: true, level: 1 }).waitFor();
  await page.getByRole("textbox", { name: "Message" }).fill("Open the review form.");
  await page.getByRole("button", { name: /^Send/ }).click();
  const card = page.getByRole("region", { name: "Computer takeover needed" });
  await card.getByRole("button", { name: "Open computer and take over" }).click();
  const dialog = page.getByRole("dialog", { name: `${bot.name}'s computer` });
  await dialog.getByRole("button", { name: "Take over", exact: true }).click();
  const frame = dialog.getByRole("img", { name: "Bot computer screen" });
  await frame.waitFor();
  await page.waitForFunction(() => document.querySelector("#desktop-frame").naturalWidth === 1024);
  const marker = `Chromium-${randomUUID()}`;
  const observed = (needle) => eventually(`Desktop browser did not report ${needle}`,
    () => docker("exec", container, "cat", "/home/desktop/browser-observed").then((log) => log.includes(needle), () => false));
  await dialog.getByRole("textbox", { name: "URL to open" }).fill(`${fixtureUrl}/set`);
  await dialog.getByRole("button", { name: "Open URL" }).click();
  await observed("/set [empty]");
  await dialog.getByRole("textbox", { name: "Send text to computer" }).fill(marker);
  await dialog.getByRole("button", { name: "Input", exact: true }).click();
  await observed(`/typed?value=${marker} fixture=alpha`);
  await dialog.getByRole("button", { name: "Return computer" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("Desktop returned to the Bot.", { exact: true }).waitFor();
  assert.equal((await client.botComputer(bot.id)).state, "ready");

  // The next handback is driven by an independent SDK workbench.
  await page.getByRole("textbox", { name: "Message" }).fill("Review the form through the workbench.");
  await page.getByRole("button", { name: /^Send/ }).click();
  await card.waitFor();
  const action = (await client.listActions()).find(({ kind }) => kind === "takeover");
  assert(action);
  const run = await client.getRun(action.runId);
  const lease = await client.takeOverComputer(bot.id, { runId: run.id, actionId: action.id, expectedAttempt: run.attempt });
  assert.equal(lease.runAttempt, run.attempt);
  const observer = await client.createUser("Other desktop operator");
  const app = await client.createApplication("Other workbench", ["bots", "computers"]);
  const other = new HyperbotClient(address, await client.issueAppCredential(app.id, observer.id));
  const otherBot = await client.createBot("Separate desktop", "Keep a separate desktop.");
  await assert.rejects(other.sendComputerInput(bot.id, lease.token, { type: "move", x: 40, y: 40 }), { status: 404 });
  await assert.rejects(client.sendComputerInput(otherBot.id, lease.token, { type: "move", x: 40, y: 40 }),
    { status: 409, code: "computer_lease_invalid" });

  await page.getByRole("button", { name: "Computer", exact: true }).click();
  const competing = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === `/api/bots/${bot.id}/computer/lease`);
  await dialog.getByRole("button", { name: "Take over", exact: true }).click();
  const rejectedLease = await competing;
  assert.equal(rejectedLease.status(), 409);
  assert.equal((await rejectedLease.json()).error, "computer_already_leased");
  assert.equal(await dialog.getByRole("button", { name: "Return computer" }).count(), 0);
  await dialog.getByRole("button", { name: "Close" }).click();
  await client.sendComputerInput(bot.id, lease.token, { type: "open_url", url: `${fixtureUrl}/set` });
  const workbenchText = `SDK-${randomUUID()}`;
  await client.sendComputerInput(bot.id, lease.token, { type: "text", text: workbenchText });
  await observed(`/typed?value=${workbenchText} fixture=alpha`);
  const captured = await screenshot(await client.computerFrame(bot.id, AbortSignal.timeout(6_000), run.id, lease.token));
  if (recording.directory) await writeFile(join(recording.directory, "sdk-before-handback.png"), captured);
  await page.reload();
  await card.waitFor();
  await client.returnComputer(bot.id, lease.token);
  await client.returnComputer(bot.id, lease.token);
  await assert.rejects(client.sendComputerInput(bot.id, lease.token, { type: "text", text: "stale input" }),
    { status: 409, code: "computer_lease_invalid" });
  const completed = await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000));
  assert.equal(completed.state, "succeeded");
  assert.equal(resumed.filter((id) => id === run.id).length, 1);
  await card.waitFor({ state: "hidden" });
  await page.getByText("Desktop returned to the Bot.", { exact: true }).nth(1).waitFor();
  assert.equal(await page.getByText("Desktop returned to the Bot.", { exact: true }).count(), 2);
});

test("a direct browser download returns a receipt and writes the file to the Bot desktop", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp("/tmp/hb-desktop-download-");
  const id = randomUUID();
  const name = `hyperbot-computer-${id}`;
  t.after(() => Promise.all([cleanDesktop(name), rm(directory, { recursive: true, force: true })]));
  const socket = join(directory, "host.sock");
  const token = randomBytes(32).toString("hex");
  await desktopHost(t, socket, token);
  const backend = new RemoteComputerBackend(socket, token);
  await backend.start(id);
  await startFixture(name);

  await backend.input(id, { type: "open_url", url: `${fixtureUrl}/read` });
  await eventually("Chromium did not open the fixture page", () => docker("exec", name, "cat",
    "/home/desktop/browser-observed").then((log) => log.includes("/read"), () => false));

  const receipt = JSON.parse(await backend.browser(id, { operation: "open", url: `${fixtureUrl}/download` }));
  assert.equal(receipt.status, "download_started");
  assert.equal(receipt.suggested_filename, "report.bin");
  await eventually("Chromium did not finish writing the download", () => docker("exec", name, "stat", "-c", "%s",
    "/home/desktop/Downloads/report.bin").then((size) => Number(size) === 256 * 513, () => false));

  const unreachable = JSON.parse(await backend.browser(id, { operation: "open", url: "http://127.0.0.1:8766/" }));
  assert.equal(unreachable.status, "navigation_unavailable");
  const page = JSON.parse(await backend.browser(id, { operation: "open", url: `${fixtureUrl}/review` }));
  assert.match(page.tab_id, /^[a-f0-9]{32}$/);
  assert.equal(page.url, `${fixtureUrl}/review`);
});

test("two real Linux desktops isolate files and login through host restart, sleep and disaster recovery", { timeout: 150_000 }, async (t) => {
  const diagnostics = desktopDiagnostics(t, "desktop-isolation");
  await docker("image", "inspect", image);
  const directory = await mkdtemp("/tmp/hb-desktop-backup-");
  const database = join(directory, "source.sqlite");
  const store = new Store(database);
  const idleMs = 10_000;
  let desktopClock = Date.now();
  const socket = join(directory, "host.sock");
  const desktopToken = randomBytes(32).toString("hex");
  let host = await desktopHost(t, socket, desktopToken);
  const backend = new RemoteComputerBackend(socket, desktopToken);
  const names = [];
  let secondMoveStarted = false;
  const finishSecondMove = Promise.withResolvers();
  const runtime = {
    async execute({ runId, input }) {
      const concurrentMove = input === "Move during the other Bot's cancellation";
      if (concurrentMove) {
        secondMoveStarted = true;
        await finishSecondMove.promise;
      }
      const command = input === "Wait for the owner"
        ? { name: "computer_request_takeover", parameters: { reason: "Sign in to the test site" } }
        : input === "List browser tabs" ? { name: "computer_browser_read", parameters: { operation: "tabs" } }
        : { name: "computer_input", parameters: concurrentMove ? { type: "move", x: 321, y: 123 } : { type: "move", x: 151, y: 241 } };
      return { protocol: 1, runId, continuation: "desktop-fixture", tools: [{
        interruptId: "desktop_tool", callId: "desktop_tool", ...command,
      }] };
    },
    async resume(runId, _continuation, [result]) { return { protocol: 1, runId, output: result.content }; },
  };
  let app = await createDesktopTestApi({
    store, token: accessToken, computers: new ComputerManager(store, backend, 2, idleMs, () => desktopClock), memories: store,
    runtime,
    compressor: new RecentTurns(), retriever: new KeywordMemories(),
  });
  diagnostics.observe(store);
  t.after(async () => {
    finishSecondMove.resolve();
    try { await app?.close(); }
    finally {
      await Promise.all([rm(directory, { recursive: true, force: true }), ...names.map(cleanDesktop)]);
    }
  });
  const client = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), accessToken);
  const alpha = await client.createBot("Alpha", "Operate the first desktop.");
  const beta = await client.createBot("Beta", "Operate the second desktop.");
  const identities = await Promise.all([alpha, beta].map(({ id }) => client.botComputer(id)));
  names.push(...identities.map(({ id }) => `hyperbot-computer-${id}`));
  diagnostics.stage("verify-desktop-isolation");
  const firstWake = performance.now();
  const readyMs = [];
  try {
    await Promise.all([alpha, beta].map(async ({ id }) => {
      const started = performance.now();
      assert.equal((await client.wakeComputer(id)).state, "ready");
      readyMs.push(performance.now() - started);
    }));
  } catch (cause) {
    const diagnostics = await Promise.all(names.map((name) => docker("logs", name).catch(({ stderr }) => stderr)));
    throw new Error(`Desktop startup failed: ${diagnostics.join("\n")}`, { cause });
  }
  assert.notEqual(identities[0].id, identities[1].id);
  const [first, second] = names;
  const bothFrames = await Promise.all([alpha, beta].map(async ({ id }) => screenshot(await client.computerFrame(id))));
  const bothFramesMs = Math.round(performance.now() - firstWake);
  assert(bothFrames.every((frame) => frame.length > 2_000));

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
  await docker("exec", second, "touch", "/home/desktop/beta-only");
  await assert.rejects(docker("exec", second, "test", "-e", "/home/desktop/alpha-only"));
  await assert.rejects(docker("exec", first, "test", "-e", "/home/desktop/beta-only"));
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
  const text = "Desktop input";
  await aInput({ type: "text", text });
  await saw(first, `/typed?value=${encodeURIComponent(text)} fixture=alpha`);
  await bInput({ type: "open_url", url: `${fixtureUrl}/read` });
  await saw(second, "/read [empty]");
  await bInput({ type: "open_url", url: `${fixtureUrl}/set-beta` });
  await saw(second, "/set-beta [empty]");
  assert(!(await screenshot(await client.computerFrame(alpha.id))).equals(bothFrames[0]));
  await client.returnComputer(alpha.id, leaseA.token);
  await client.returnComputer(beta.id, leaseB.token);
  assert.equal(await docker("exec", first, "xclip", "-out", "-selection", "clipboard"), "");

  diagnostics.stage("recover-desktop-host");
  const oldLease = await client.takeOverComputer(alpha.id);
  const previousStart = await docker("inspect", first, "--format", "{{.State.StartedAt}}");
  const beforeRestart = await pointer(first);
  const hostExited = once(host.child, "exit");
  host.child.kill("SIGKILL");
  await hostExited;
  assert.equal((await client.getBot(alpha.id)).id, alpha.id);
  assert.equal(await docker("inspect", first, "--format", "{{.State.Running}}"), "true");
  host = await desktopHost(t, socket, desktopToken);
  await assert.rejects(client.sendComputerInput(alpha.id, oldLease.token, { type: "move", x: 901, y: 600 }), { status: 503 });
  assert.equal(await pointer(first), beforeRestart);
  assert.equal((await client.wakeComputer(alpha.id)).id, identities[0].id);
  assert.equal(await docker("inspect", first, "--format", "{{.State.StartedAt}}"), previousStart);
  await assert.rejects(client.sendComputerInput(alpha.id, oldLease.token, { type: "move", x: 901, y: 600 }), { status: 409 });
  const reconnected = await client.takeOverComputer(alpha.id);
  await client.sendComputerInput(alpha.id, reconnected.token, { type: "open_url", url: `${fixtureUrl}/host-restarted` });
  await saw(first, "/host-restarted fixture=alpha");
  await client.returnComputer(alpha.id, reconnected.token);

  diagnostics.stage("verify-takeover-and-cancellation");
  await client.setBotTool(alpha.id, "computer_request_takeover", true);
  await client.setBotTool(beta.id, "computer_input", true);
  for (const bot of [alpha, beta]) await client.setBotTool(bot.id, "computer_browser_read", true);
  const runA = await client.createRun(alpha.id, "Wait for the owner", randomUUID());
  let takeover;
  await eventually("The first Bot did not request takeover", async () => {
    takeover = (await client.listActions(runA.id)).find(({ kind }) => kind === "takeover");
    return !!takeover;
  });
  const activeLease = await client.takeOverComputer(alpha.id, { actionId: takeover.id, expectedAttempt: runA.attempt ?? 0 });
  assert.equal(activeLease.runAttempt, runA.attempt ?? 0);
  async function browserTabs(bot) {
    const run = await client.createRun(bot.id, "List browser tabs", randomUUID());
    return (await client.waitForRun(run.id, undefined, AbortSignal.timeout(10_000))).output;
  }
  const waiting = await client.createRun(alpha.id, "List browser tabs", randomUUID());
  await eventually("The Agent did not wait for the human to release the desktop", async () =>
    (await client.getRun(waiting.id)).state === "waiting_computer");
  const visibleTabs = JSON.parse(await browserTabs(beta));
  assert(visibleTabs.some(({ url }) => url === `${fixtureUrl}/read`));
  assert(!visibleTabs.some(({ url }) => url === `${fixtureUrl}/set`));
  const runB = await client.createRun(beta.id, "Move the pointer", randomUUID());
  assert.equal((await client.waitForRun(runB.id, undefined, AbortSignal.timeout(10_000))).output, "Desktop input sent.");
  assert.match(await pointer(second), /^X=151\nY=241/m);
  assert.doesNotMatch(await pointer(first), /^X=151\nY=241/m);
  const concurrentB = await client.createRun(beta.id, "Move during the other Bot's cancellation", randomUUID());
  try {
    await eventually("The second Bot did not start its concurrent run", () => secondMoveStarted);
    assert.equal((await client.cancelRun(runA.id, runA.attempt ?? 0)).state, "cancelled");
    await assert.rejects(client.sendComputerInput(alpha.id, activeLease.token, { type: "move", x: 160, y: 250 }), { status: 409 });
    assert.equal((await client.getRun(concurrentB.id)).state, "running");
  } finally {
    finishSecondMove.resolve();
  }
  assert.equal((await client.waitForRun(concurrentB.id, undefined, AbortSignal.timeout(10_000))).output, "Desktop input sent.");
  assert.match(await pointer(second), /^X=321\nY=123/m);
  assert.doesNotMatch(await pointer(first), /^X=321\nY=123/m);
  const released = await client.waitForRun(waiting.id, undefined, AbortSignal.timeout(10_000));
  const alphaTabs = JSON.parse(released.output);
  assert(alphaTabs.some(({ url }) => url === `${fixtureUrl}/host-restarted`));
  assert(!alphaTabs.some(({ url }) => url === `${fixtureUrl}/read`));

  diagnostics.stage("verify-sleep-and-wake");
  const sleepStarted = performance.now();
  assert.equal((await client.sleepComputer(alpha.id)).state, "sleeping");
  const sleepMs = Math.round(performance.now() - sleepStarted);
  assert.equal(await docker("inspect", first, "--format", "{{.State.Running}}"), "false");
  assert.equal((await client.botComputer(beta.id)).state, "ready");
  const wakeStarted = performance.now();
  assert.equal((await client.wakeComputer(alpha.id)).id, identities[0].id);
  const wakeMs = Math.round(performance.now() - wakeStarted);
  await docker("exec", first, "test", "-f", "/home/desktop/alpha-only");
  await startFixture(first);
  const revivedLease = await client.takeOverComputer(alpha.id);
  await client.sendComputerInput(alpha.id, revivedLease.token, { type: "open_url", url: `${fixtureUrl}/read` });
  await saw(first, "/read fixture=alpha");
  await client.returnComputer(alpha.id, revivedLease.token);

  const betaLease = await client.takeOverComputer(beta.id);
  desktopClock += idleMs - 1;
  assert((await screenshot(await client.computerFrame(alpha.id))).length > 2_000);
  desktopClock += 2;
  await eventually("An idle preview kept the first Bot's computer awake", async () =>
    await docker("inspect", first, "--format", "{{.State.Running}}") === "false");
  await assert.rejects(client.computerFrame(alpha.id), { status: 409, code: "computer_not_ready" });
  assert.equal((await client.botComputer(beta.id)).state, "takeover");
  await client.sendComputerInput(beta.id, betaLease.token, { type: "move", x: 201, y: 201 });
  assert.match(await pointer(second), /^X=201\nY=201/m);
  assert.equal((await client.wakeComputer(alpha.id)).id, identities[0].id);
  await docker("exec", first, "test", "-f", "/home/desktop/alpha-only");
  await startFixture(first);
  const afterAutoSleep = await client.takeOverComputer(alpha.id);
  await client.sendComputerInput(alpha.id, afterAutoSleep.token, { type: "open_url", url: `${fixtureUrl}/idle-resumed` });
  await saw(first, "/idle-resumed fixture=alpha");
  await client.returnComputer(alpha.id, afterAutoSleep.token);
  await client.returnComputer(beta.id, betaLease.token);

  const bundle = join(directory, "bundle");
  const restoredDatabase = join(directory, "restored", "hyperbot.sqlite");
  const archives = new DockerDesktopArchives(image, cli);
  diagnostics.stage("verify-backup-and-restore");
  await assert.rejects(createBackup(database, bundle, archives), /Sleep the computer/);
  await Promise.all([alpha, beta].map(({ id }) => client.sleepComputer(id)));
  await app.close();
  app = undefined;
  const legacyArtifactId = randomUUID();
  const legacyBytes = Buffer.from([0, 14, 128, 255]);
  const source = new Store(database);
  try {
    new FileArtifactStore(join(directory, "artifacts")).put(legacyArtifactId, legacyBytes);
    source.tools.registerArtifact({ id: legacyArtifactId, runId: runB.id, name: "legacy.bin", mediaType: "application/octet-stream",
      size: legacyBytes.length, createdAt: new Date().toISOString(), published: false });
  } finally { source.close(); }
  assert.deepEqual(await createBackup(database, bundle, archives), { artifacts: 1, desktopProfiles: 2 });
  const legacyBundle = join(directory, "legacy-bundle");
  const { databaseSha256, artifacts, desktops } = JSON.parse(await readFile(join(bundle, "manifest.json"), "utf8"));
  await mkdir(join(legacyBundle, "desktops"), { recursive: true });
  await link(join(bundle, "hyperbot.sqlite"), join(legacyBundle, "hyperbot.sqlite"));
  await mkdir(join(legacyBundle, "artifacts"));
  await link(join(bundle, "artifacts", legacyArtifactId), join(legacyBundle, "artifacts", legacyArtifactId));
  for (const { id } of desktops) await link(join(bundle, "desktops", `${id}.archive`), join(legacyBundle, "desktops", `${id}.tar`));
  await writeFile(join(legacyBundle, "manifest.json"), JSON.stringify({ version: 1, databaseSha256, artifacts, desktops }));
  await assert.rejects(restoreBackup(legacyBundle, restoredDatabase, archives), /already exists/);
  await assert.rejects(restoreBackup(bundle, restoredDatabase, archives), /already exists/);
  await assert.rejects(readFile(restoredDatabase), { code: "ENOENT" });
  // Remove the isolated test desktops to simulate loss of the original Docker volumes.
  await Promise.all(names.map(cleanDesktop));
  let transferred = 0;
  await assert.rejects(restoreBackup(bundle, restoredDatabase, {
    id: archives.id, version: archives.version, restoreFormats: archives.restoreFormats,
    checkRestore: (...args) => archives.checkRestore(...args),
    restore: (...args) => {
      if (++transferred === 2) throw new Error("Simulated failure between profile imports");
      return archives.restore(...args);
    },
  }), /Simulated failure/);
  await assert.rejects(readFile(restoredDatabase), { code: "ENOENT" });
  await assert.rejects(runFile(process.execPath, ["apps/server/dist/main.js"], {
    env: { ...process.env, HYPERBOT_DB: restoredDatabase, HYPERBOT_API_TOKEN: accessToken,
      HYPERBOT_WORKER_TOKEN: "backup-desktop-test-worker-token", HYPERBOT_PORT: "0" }, timeout: 5_000,
  }), { stderr: /restore is unfinished/ });
  assert.deepEqual(await restoreBackup(bundle, restoredDatabase, archives), { artifacts: 1, desktopProfiles: 2 });
  diagnostics.stage("verify-restored-profiles");
  const recovered = new Store(restoredDatabase);
  app = await createDesktopTestApi({
    store: recovered, token: accessToken, computers: new ComputerManager(recovered, backend), memories: recovered,
    artifacts: new FileArtifactStore(join(directory, "restored", "artifacts")),
    runtime, compressor: new RecentTurns(), retriever: new KeywordMemories(),
  });
  diagnostics.observe(recovered);
  const restored = new HyperbotClient(await app.listen({ host: "127.0.0.1", port: 0 }), accessToken);
  const restoredArtifact = join(directory, "restored", "artifacts", legacyArtifactId);
  assert.deepEqual(Buffer.from(await (await restored.downloadArtifact(legacyArtifactId)).arrayBuffer()), legacyBytes);
  await writeFile(restoredArtifact, Buffer.alloc(legacyBytes.length));
  try {
    await assert.rejects(restored.downloadArtifact(legacyArtifactId), { status: 404, code: "artifact_content_unavailable" });
  } finally { await writeFile(restoredArtifact, legacyBytes); }
  assert.deepEqual(await Promise.all([alpha, beta].map(async ({ id }) => (await restored.botComputer(id)).id)),
    identities.map(({ id }) => id));
  await Promise.all([alpha, beta].map(({ id }) => restored.wakeComputer(id)));
  await docker("exec", first, "test", "-f", "/home/desktop/alpha-only");
  await docker("exec", second, "test", "-f", "/home/desktop/beta-only");
  await assert.rejects(docker("exec", second, "test", "-e", "/home/desktop/alpha-only"));
  await assert.rejects(docker("exec", first, "test", "-e", "/home/desktop/beta-only"));
  await Promise.all(names.map(startFixture));
  for (const [bot, container, cookie] of [[alpha, first, "fixture=alpha"], [beta, second, "fixture=beta"]]) {
    const lease = await restored.takeOverComputer(bot.id);
    await restored.sendComputerInput(bot.id, lease.token, { type: "open_url", url: `${fixtureUrl}/restored` });
    await saw(container, `/restored ${cookie}`);
    await restored.returnComputer(bot.id, lease.token);
  }
  await writePerformanceReport("test-results/performance/desktops.json", {
    image, hostPlatform: process.platform, hostArch: process.arch, coldStartToReadyMs: distribution(readyMs),
    twoColdStartsToBothFramesMs: bothFramesMs, oneStopMs: sleepMs, oneWakeWithProfileMs: wakeMs,
  });
  diagnostics.stage("complete");
});

test(liveBriefing ? "DeepSeek and Composio deliver a reviewed briefing through two desktops"
  : liveConnectorRead ? "DeepSeek and read-only Composio deliver a reviewed briefing from a signed fixture event through two desktops"
  : liveModel ? "DeepSeek and a signed fixture event deliver a reviewed briefing through two desktops"
    : "signed connector, weekday schedule and Webhook deliver a reviewed group briefing through Agent Core and two desktops",
  { timeout: liveModel ? 900_000 : 150_000 }, async (t) => {
  const diagnostics = desktopDiagnostics(t, groupReportName);
  const startedAt = performance.now();
  const cloud = liveModel ? deepSeekSettings() : undefined;
  const connection = liveBriefing || liveConnectorRead ? composioSettings() : undefined;
  const repository = connection?.repository ?? { owner: "fixture-owner", repo: "morning-report" };
  const pushToken = liveBriefing ? githubAcceptanceToken(repository, githubEnvironment) : undefined;
  const readRepo = "GITHUB_GET_A_REPOSITORY";
  const trigger = "GITHUB_COMMIT_EVENT";
  const authConfigId = connection?.authConfigId ?? "ac_desktop_fixture";
  const connectedAccountId = connection?.remoteId ?? "ca_desktop_fixture";
  const remoteTriggerId = liveBriefing ? await activeGithubTrigger(connection, process.env.HYPERBOT_COMPOSIO_LIVE_TRIGGER_ID?.trim())
    : "ti_desktop_fixture";
  const signingSecret = randomBytes(32).toString("hex");
  const repositoryReads = [];
  let forwardedCompletions = 0;
  let download = { path: "download", name: "report.bin" };
  let reviewerId;
  let staged;
  const operatorId = connection?.userId ?? localAdmin.userId;
  const reportTitle = "Briefing summary";
  const reviewUrl = `${fixtureUrl}/review`;
  const reviewNote = "checked_after_handback";
  const reportPreference = `Use this morning briefing title:${reportTitle}`;
  const privateNote = "PRIVATE_REVIEWER_NOTE";
  const scoutNote = "SCOUT_MEMORY_ONLY";
  const reportName = "Morning briefing.md";
  const standaloneInput = "Use the original report attachment in a standalone task";
  const reportText = (title) => `# ${title}\n\n- The test repository and attachment were verified.\n`;
  const reviewerTask = (name, challenge) => [
    `Call computer_stage_artifact with the ID of the only attachment named ${name} in input_artifacts. Wait for approval.`,
    `Call computer_browser_input with operation=open and url=${reviewUrl}.`,
    ...(challenge ? [
      "Save the page's tab_id, then call computer_request_takeover to ask the user to sign in. After they return the computer, call computer_read_window to check the authenticated page.",
      `Inspect the saved tab_id with computer_browser_read and operation=inspect. Then call computer_browser_input with operation=fill, expected_url=${reviewUrl}, name=Review note, and text=${reviewNote}.`,
      `Use computer_browser_input to click the element with role=button, name=Confirm review, and expected_url=${reviewUrl}.`,
    ] : ["Open the page only once. Use the existing sign-in state. Once it opens, immediately call save_text_artifact. Stop browsing, reading the window, or submitting forms."]),
    `Find the pinned briefing title in bot_notes. Call save_text_artifact to save ${reportName} as Markdown. Use # followed by the remembered title on the first line. Write one sentence confirming that the test repository and attachment were checked.`,
    "After save approval, reply: The morning briefing is complete.",
  ].join(" ");
  const liveInstruction = (path, name, challenge) => [
    `Perform these steps in order. Call ${readRepo} to read the repository with arguments ${JSON.stringify(repository)}. If reading fails, stop and report the failure.`,
    `Call computer_input with type=open_url and url=${fixtureUrl}/${path} to download the report. Call computer_export_file to export Downloads/${name}, then wait for approval.`,
    `Call delegate with the saved artifact ID in artifact_ids, the only authorized receiving bot ${reviewerId}, and the summary "Verified the test repository and downloaded the report".`,
    `Pass the following as the delegate instruction verbatim: ${reviewerTask(name, challenge)}`,
  ].join(" ");
  const requests = [];
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw);
    if (body.tools?.some(({ function: tool }) => tool.name === "computer_view")
      || body.messages.some(({ content }) => Array.isArray(content) && content.some(({ type }) => type === "image_url"))) {
      response.writeHead(400).end();
      return;
    }
    requests.push(body);
    if (cloud) {
      if (await forwardDeepSeek(cloud, request, response, raw, body)) forwardedCompletions += 1;
      return;
    }
    const tools = new Set(body.tools?.map(({ function: tool }) => tool.name));
    const results = new Map(body.messages.filter(({ role }) => role === "tool").map(({ tool_call_id, content }) => [tool_call_id, content]));
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    let reply;
    if (body.messages.some(({ content }) => typeof content === "string" && content.includes('"decision":"ignore|respond|intervene"'))) {
      reply = { role: "assistant", content: JSON.stringify({ decision: "ignore", effort: "quick", reason: "Explicit route fixture" }) };
    } else if (tools.has("delegate")) {
      if (!results.has("connector-read")) reply = call("connector-read", readRepo, repository);
      else if (!results.has("download")) reply = call("download", "computer_input", { type: "open_url", url: `${fixtureUrl}/${download.path}` });
      else if (!results.has("export")) reply = call("export", "computer_export_file", { path: `Downloads/${download.name}` });
      else reply = call("delegate", "delegate", { bot_id: reviewerId, instruction: "Stage the attachment on the receiving computer", summary: "Downloaded binary report",
        artifact_ids: [results.get("export").match(/Artifact ID: ([a-f0-9-]{36})/)?.[1]] });
    } else {
      const input = body.messages.find(({ role, content }) => role === "user" && typeof content === "string"
        && content.includes('"input_artifacts"'));
      const context = input ? JSON.parse(input.content) : {};
      if (context.current_request === standaloneInput) {
        if (!results.has("stage-standalone")) {
          reply = call("stage-standalone", "computer_stage_artifact", { artifact_id: context.input_artifacts?.[0]?.id });
        } else {
          const placed = String(results.get("stage-standalone")).includes("Read-only task copy");
          reply = { role: "assistant", content: placed ? "The standalone task retrieved the report attachment." : "The standalone task could not read the report." };
        }
      } else if (!results.has("stage")) {
        reply = call("stage", "computer_stage_artifact", { artifact_id: context.input_artifacts?.[0]?.id });
      } else if (!results.has("review")) {
        staged = results.get("stage");
        reply = call("review", "computer_browser_input", { operation: "open", url: reviewUrl });
      } else if (download.name === "report.bin" && !results.has("human")) {
        reply = call("human", "computer_request_takeover", { reason: "Sign in to the test reference page, then return the computer." });
      } else if (download.name === "report.bin" && !results.has("review-tree")) {
        reply = call("review-tree", "computer_read_window", {});
      } else if (download.name === "report.bin" && !String(results.get("review-tree")).includes("Authenticated report")) {
        reply = { role: "assistant", content: `Unable to verify the authenticated page: ${results.get("review-tree")}` };
      } else if (download.name === "report.bin" && !results.has("inspect-page")) {
        const { tab_id } = JSON.parse(results.get("review"));
        reply = call("inspect-page", "computer_browser_read", { operation: "inspect", tab_id });
      } else if (download.name === "report.bin" && !String(results.get("inspect-page")).includes("Confirm review")) {
        reply = { role: "assistant", content: "The authenticated browser form was unavailable." };
      } else if (download.name === "report.bin" && !results.has("fill-note")) {
        const { tab_id } = JSON.parse(results.get("review"));
        reply = call("fill-note", "computer_browser_input", { operation: "fill", tab_id, expected_url: reviewUrl,
          name: "Review note", text: reviewNote });
      } else if (download.name === "report.bin" && !results.has("confirm-review")) {
        const { tab_id } = JSON.parse(results.get("review"));
        reply = call("confirm-review", "computer_browser_input", { operation: "click", tab_id, expected_url: reviewUrl,
          role: "button", name: "Confirm review" });
      } else if (!results.has("briefing")) {
        const notes = context.bot_notes ?? [];
        const title = notes.find((note) => note.startsWith("Use this morning briefing title:"))?.split(":")[1] ?? "Missing title preference";
        reply = call("briefing", "save_text_artifact", { name: reportName, text: reportText(title), format: "markdown" });
      } else {
        reply = { role: "assistant", content: "The morning briefing is complete." };
      }
    }
    modelReply(response, body, reply, { id: `desktop-file-${requests.length}`, model: "desktop-file-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const workerToken = "desktop-file-worker-test-token";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "packages/agent-core/worker/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: cloud?.model ?? "desktop-file-fixture",
    HYPERBOT_MODEL_ACCEPTS_IMAGES: "0",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture-key",
    HYPERBOT_COMPOSIO_API_KEY: "",
  }, "Hyperbot worker listening at ", { includeDiagnostics: !cloud });
  const directory = await mkdtemp("/tmp/hb-morning-");
  const database = join(directory, "hyperbot.sqlite");
  const seed = new Store(database);
  if (operatorId !== localAdmin.userId) {
    const users = new Sqlite(database);
    try { users.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(operatorId, "Integration operator"); }
    finally { users.close(); }
  }
  const scout = seed.createBot("Data Bot", "Read the repository and export the original report. Follow the specified tool order for the handoff.", operatorId);
  const reviewer = seed.createBot("Briefing Bot", "Review the authorized attachment and deliver the briefing. Follow the handoff instructions and select the title from shared memory.", operatorId);
  seed.addMemory(reviewer.id, reportPreference, { visibility: "shared", pinned: true });
  seed.addMemory(reviewer.id, privateNote, { pinned: true });
  seed.addMemory(scout.id, scoutNote, { visibility: "shared", pinned: true });
  seed.close();
  reviewerId = reviewer.id;
  const store = new Store(database);
  const socket = join(directory, "host.sock");
  const desktopToken = randomBytes(32).toString("hex");
  await desktopHost(t, socket, desktopToken);
  const backend = new RemoteComputerBackend(socket, desktopToken);
  const composio = new ComposioSdkTransport(connection?.apiKey ?? "desktop-integration-fixture-key");
  const connector = new ComposioProvider(store, {
    isActive: (account) => connection ? composio.isActive(account) : Promise.resolve(account.remoteId === connectedAccountId),
    createTrigger: async (account, name, input, allowed) => {
      assert.equal(account.remoteId, connectedAccountId);
      assert.equal(name, trigger);
      assert.deepEqual(input, repository);
      assert(allowed());
      return remoteTriggerId;
    },
    loadTool: async (name) => {
      assert.equal(name, readRepo);
      if (connection) return composio.loadTool(name);
      return { toolkit: "github", description: "Read the fixture repository", parameters: { type: "object",
        properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["owner", "repo"], additionalProperties: false } };
    },
    execute: async (account, name, input, signal, allowed) => {
      assert.equal(account.remoteId, connectedAccountId);
      assert.equal(name, readRepo);
      assert.deepEqual(input, repository);
      assert(allowed() && !signal.aborted);
      if (connection) {
        const result = await composio.execute(account, name, input, signal, allowed);
        const names = [...(JSON.stringify(result) ?? "").matchAll(/"full_name"\s*:\s*"([^"]+)"/g)];
        assert.ok(names.some(([, fullName]) => fullName.toLowerCase() === `${input.owner}/${input.repo}`.toLowerCase()),
          "Live Composio result did not identify the configured test repository");
        repositoryReads.push(input.repo);
        return result;
      }
      repositoryReads.push(input.repo);
      return { full_name: `${input.owner}/${input.repo}` };
    },
    verifyEvent: (...args) => composio.verifyEvent(...args),
  }, readConnectorPolicy(JSON.stringify({
    github: { authConfigId, tools: { [readRepo]: "read" }, triggers: [trigger] },
  })), new URL("http://127.0.0.1"), signingSecret);
  let now = Date.parse("2027-01-04T00:00:00Z");
  const api = await createDesktopTestApi({
    store, token: accessToken, runtime: new WorkerRuntime(new URL(worker.address), workerToken, cloud ? 175_000 : undefined),
    computers: new ComputerManager(store, backend), memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
    connector, clock: () => now, schedulePollMs: 25, artifacts: new FileArtifactStore(join(directory, "artifacts")),
  });
  diagnostics.observe(store);
  const names = [];
  t.after(async () => {
    try { await api.close(); }
    finally {
      await Promise.all([rm(directory, { recursive: true, force: true }), ...names.map(cleanDesktop)]);
    }
  });
  const address = await api.listen({ port: 0, host: "127.0.0.1" });
  const admin = new HyperbotClient(address, accessToken);
  const scopes = ["bots", "groups", "computers", "connections"];
  const app = connection ? await admin.createApplication("Live group acceptance", scopes) : undefined;
  const principal = app ? { userId: operatorId, appId: app.id, scopes } : localAdmin;
  const owner = app ? new HyperbotClient(address, await admin.issueAppCredential(app.id, operatorId)) : admin;
  const linkState = randomBytes(32).toString("base64url");
  store.connections.saveLink(randomUUID(), linkState, principal, "github", authConfigId, connectedAccountId, Date.now() + 300_000);
  const callback = new URL("/v1/connections/callback", address);
  callback.search = new URLSearchParams({ hb_state: linkState, status: "success", connected_account_id: connectedAccountId });
  const linked = await fetch(callback, { signal: AbortSignal.timeout(20_000), redirect: "error" });
  assert.equal(linked.status, 200, "The configured account could not be associated with the acceptance user");
  await linked.body?.cancel();
  const { features } = await owner.capabilities();
  assert(features.includes("persistent-agent"));
  assert(features.includes("desktop-browser"));
  const [alpha, beta] = await Promise.all([scout, reviewer].map(({ id }) => owner.botComputer(id)));
  names.push(...[alpha, beta].map(({ id }) => `hyperbot-computer-${id}`));
  const [first, second] = names;
  diagnostics.stage("start-group-desktops");
  await Promise.all([scout, reviewer].map(({ id }) => owner.wakeComputer(id)));
  await Promise.all([first, second].map(startFixture));
  const group = await owner.createGroup("Morning briefing group");
  for (const bot of [scout, reviewer]) await owner.addGroupMember(group.id, "bot", bot.id);
  const viewer = await admin.createUser("Viewer");
  const reader = await admin.createApplication("Group viewer", ["groups", "computers"]);
  const other = new HyperbotClient(address, await admin.issueAppCredential(reader.id, viewer.id));
  await owner.addGroupMember(group.id, "user", viewer.id);
  const members = await other.listGroupMembers(group.id);
  assert.deepEqual(new Set(members.map(({ kind, id }) => `${kind}:${id}`)), new Set([
    `user:${operatorId}`, `user:${viewer.id}`, `bot:${scout.id}`, `bot:${reviewer.id}`,
  ]));
  assert.deepEqual(new Set((await owner.listMemories(reviewer.id)).map(({ text }) => text)), new Set([reportPreference, privateNote]));
  await owner.setBotTool(scout.id, "computer_input", true);
  await owner.setBotTool(scout.id, "computer_export_file", true);
  await owner.setBotTool(reviewer.id, "computer_stage_artifact", true);
  await owner.setBotTool(reviewer.id, "computer_input", true);
  await owner.setBotTool(reviewer.id, "computer_view", true);
  await owner.setBotTool(reviewer.id, "computer_read_window", true);
  await owner.setBotTool(reviewer.id, "computer_browser_read", true);
  await owner.setBotTool(reviewer.id, "computer_browser_input", true);
  await owner.setBotTool(reviewer.id, "computer_request_takeover", true);
  await owner.setBotTool(reviewer.id, "save_text_artifact", true);
  const [account] = await owner.listConnections();
  await owner.grantConnection(account.id, { botId: scout.id, groupId: group.id, tool: readRepo, fixedArguments: repository });
  const target = (path, fileName, challenge = false) => ({ botId: scout.id, groupId: group.id, handoffBotId: reviewer.id,
    instruction: cloud ? liveInstruction(path, fileName, challenge) : "Check the commit, download the report, then hand it to the review Bot" });
  const triggerSpec = {
    ...target("download", "report.bin", true), name: "Commit report",
    connectionId: account.id, trigger, triggerConfig: repository, payloadFields: ["message"],
  };
  if (liveBriefing) {
    assert.ok(store.canConfigureAutomation(principal, scout.id, triggerSpec));
    assert.ok(store.connectorTriggers.save(triggerSpec, principal, remoteTriggerId));
  } else await owner.createConnectorTrigger(triggerSpec);
  const schedule = await owner.createSchedule({
    ...target("scheduled-download", "scheduled-report.bin"), name: "Weekday report",
    cadence: "weekdays", startAtLocal: "2027-01-04T00:01", timeZone: "UTC",
  });
  const webhook = await owner.createWebhook({ ...target("webhook-download", "webhook-report.bin"),
    name: "General briefing Webhook", authentication: "bearer", payloadFields: ["message"] });
  diagnostics.stage("deliver-connector-event");
  const triggerStartedAt = performance.now();
  const triggerReceipt = liveBriefing ? await receiveGithubCommit(connection, remoteTriggerId, pushToken, {
    signal: AbortSignal.any([t.signal, AbortSignal.timeout(240_000)]),
  }) : {
    id: "fixture-commit-1", type: "composio.trigger.message", timestamp: new Date().toISOString(), data: { message: "Report available" },
    metadata: { log_id: "desktop-log", trigger_slug: trigger, trigger_id: remoteTriggerId,
      connected_account_id: connectedAccountId, auth_config_id: authConfigId, user_id: operatorId },
  };
  const triggerReceivedMs = Math.round(performance.now() - triggerStartedAt);
  const eventId = triggerReceipt.id;
  const event = JSON.stringify(triggerReceipt);
  function deliver(valid = true) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", signingSecret).update(`${eventId}.${timestamp}.${event}`).digest("base64");
    return fetch(new URL("/v1/hooks/composio", address), {
      method: "POST", body: event, headers: { "content-type": "application/json", "webhook-id": eventId,
        "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}${valid ? "" : "invalid"}`,
        "x-composio-webhook-version": "V3" },
    });
  }
  assert.equal((await deliver(false)).status, 401);
  const accepted = await deliver();
  assert.equal(accepted.status, 202);
  const parent = await owner.getRun((await accepted.json()).runId);
  assert.equal(parent.triggerSource, "composio");
  assert.ok(parent.input.includes(triggerReceipt.data.message), "The run did not receive the accepted event message");
  const stageTimeout = cloud ? 100_000 : 16_000;
  function toolResponse(body, name, predicate = () => true) {
    const callIds = new Set(body.messages.flatMap(({ tool_calls = [] }) => tool_calls).filter(({ function: call }) => call.name === name)
      .map(({ id }) => id));
    return body.messages.find(({ role, tool_call_id, content }) => role === "tool"
      && callIds.has(tool_call_id) && typeof content === "string" && predicate(content));
  }
  function terminalFailure(run, stage) {
    if (["failed", "interrupted", "cancelled", "succeeded"].includes(run.state)) {
      assert.fail(`Run ${run.id} reached ${run.state} before ${stage} (${run.error ?? "no run error"})`);
    }
  }
  async function approveFor(runId, toolName) {
    let action;
    await eventually(`Run ${runId} did not request ${toolName}`, async () => {
      action = (await owner.listActions(runId)).find((item) => item.toolName === toolName);
      if (!action) terminalFailure(await owner.getRun(runId), toolName);
      return !!action;
    }, stageTimeout);
    return action;
  }
  async function handoffOf(runId) {
    let childId;
    await eventually(`Run ${runId} did not hand off`, async () => {
      const run = await owner.getRun(runId);
      childId = run.childRunId;
      if (!childId) terminalFailure(run, "handoff");
      return !!childId;
    }, stageTimeout);
    return childId;
  }
  const approval = await approveFor(parent.id, "computer_export_file");
  assert(repositoryReads.length > 0, "The first briefing did not read the configured repository");
  assert.deepEqual(approval.parameters, { path: "Downloads/report.bin" });
  await assert.rejects(other.resolveAction(approval.id, { decision: "approve" }), { status: 404 });
  assert.deepEqual(await owner.listArtifacts(parent.id), []);
  const bytes = Buffer.alloc(256 * 513);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 256;
  const hash = createHash("sha256").update(bytes).digest("hex");
  async function verifyDownload(name) {
    await eventually(`Chromium did not save ${name}`, async () => {
      const result = await docker("exec", first, "sha256sum", `/home/desktop/Downloads/${name}`).catch(() => "");
      return result.startsWith(hash);
    });
  }
  await verifyDownload("report.bin");
  await owner.resolveAction(approval.id, { decision: "approve" });
  const childId = await handoffOf(parent.id);
  const [artifact] = await owner.listArtifacts(parent.id);
  assert.deepEqual([artifact.name, artifact.mediaType, artifact.size, artifact.published],
    ["report.bin", "application/octet-stream", bytes.length, false]);
  await assert.rejects(other.downloadArtifact(artifact.id), { status: 404 });
  assert.deepEqual(await other.listInputArtifacts(childId), []);
  let reconnectFrom;
  async function expectComposioDuplicate() {
    const duplicate = await deliver();
    assert.equal(duplicate.status, 200);
    assert.deepEqual(await duplicate.json(), { runId: parent.id, duplicate: true });
  }
  async function reviewerVisited() {
    const log = await docker("exec", second, "cat", "/home/desktop/browser-observed").catch(() => "");
    return log.split("\n").filter((line) => line === "/review fixture_review=granted").length;
  }
  async function acceptReport(parentId, reviewId, source, challenge = false) {
    const previousVisits = await reviewerVisited();
    const importApproval = await approveFor(reviewId, "computer_stage_artifact");
    assert.deepEqual(importApproval.parameters, { artifact_id: source.id });
    assert.deepEqual(importApproval.inputArtifact, { id: source.id, name: source.name });
    await owner.resolveAction(importApproval.id, { decision: "approve" });

    if (challenge) {
      const takeover = await approveFor(reviewId, "computer_request_takeover");
      assert.equal(takeover.kind, "takeover");
      assert((await owner.listActions()).some(({ id }) => id === takeover.id));
      assert.equal((await owner.getRun(reviewId)).state, "waiting_user");
      await assert.rejects(other.takeOverComputer(reviewer.id, { actionId: takeover.id }), { status: 404 });
      const ownerLease = await owner.takeOverComputer(reviewer.id, { actionId: takeover.id });
      assert.deepEqual([ownerLease.computerId, (await owner.botComputer(reviewer.id)).runId], [beta.id, reviewId]);
      assert.equal((await owner.botComputer(reviewer.id)).state, "takeover");
      reconnectFrom = (await other.groupChat(group.id)).eventCursor;

      const before = requests.length;
      await expectComposioDuplicate();
      await eventually("Reviewer desktop did not show the login fixture", async () =>
        (await docker("exec", second, "cat", "/home/desktop/browser-observed")).split("\n").includes("/review [empty]"));
      async function reviewFrame() {
        try { return await screenshot(await owner.computerFrame(reviewer.id)); }
        catch (error) {
          if (error.status !== 503 || error.code !== "computer_frame_unavailable") throw error;
          return undefined;
        }
      }
      let loginFrame;
      await eventually("The login frame was unavailable", async () => {
        loginFrame = await reviewFrame();
        return !!loginFrame;
      });
      await owner.sendComputerInput(reviewer.id, ownerLease.token, { type: "text", text: "fixture-review-code" });
      await owner.sendComputerInput(reviewer.id, ownerLease.token, { type: "key", keys: ["Enter"] });
      await eventually("Human input did not finish the login on the reviewer's browser", async () =>
        (await docker("exec", second, "cat", "/home/desktop/browser-observed")).split("\n").includes("/review fixture_review=granted"));
      await eventually("Authenticated page was not visible", async () => {
        const frame = await reviewFrame();
        return !!frame && !frame.equals(loginFrame);
      });
      assert.equal(requests.length, before);
      assert.equal((await owner.getRun(reviewId)).state, "waiting_user");
      await owner.returnComputer(reviewer.id, ownerLease.token);
      await assert.rejects(owner.sendComputerInput(reviewer.id, ownerLease.token, { type: "key", keys: ["Enter"] }), { status: 409 });
      await eventually("Agent Core did not receive the authenticated accessibility tree after handback", () =>
        requests.some((body) => toolResponse(body, "computer_read_window", (content) => content.includes("Authenticated report"))), stageTimeout);
      await eventually("Playwright did not submit the reviewed browser form after handback", async () =>
        (await docker("exec", second, "cat", "/home/desktop/browser-observed")).split("\n")
          .includes(`/review-confirmation?note=${reviewNote} fixture_review=granted`), stageTimeout);
      await owner.returnComputer(reviewer.id, ownerLease.token);
      await assert.rejects(other.returnComputer(reviewer.id, ownerLease.token), { status: 404 });
    }

    await eventually(`Reviewer browser did not use its authorized profile for ${reviewId}`,
      async () => await reviewerVisited() > previousVisits);
    const approval = await approveFor(reviewId, "save_text_artifact");
    if (cloud) {
      const { name, text, format } = approval.parameters;
      assert.ok(name === reportName && format === "markdown" && typeof text === "string"
        && text.split(/\r?\n/, 1)[0].trim() === `# ${reportTitle}`, "Live briefing did not use the expected Markdown and shared Bot memory");
    } else assert.deepEqual(approval.parameters, { name: reportName, text: reportText(reportTitle), format: "markdown" });
    await owner.resolveAction(approval.id, { decision: "approve" });
    const final = await owner.waitForRun(parentId, undefined, AbortSignal.timeout(cloud ? 100_000 : 25_000));
    assert.ok(final.state === "succeeded" && final.output?.includes("The morning briefing is complete") && final.childRunId === reviewId,
      `Briefing ${parentId} did not publish its expected result (${final.error ?? final.state})`);
    const [briefing] = await owner.listArtifacts(reviewId);
    assert.deepEqual([briefing.runId, briefing.name, briefing.mediaType, briefing.published], [reviewId, reportName, "text/markdown", false]);
    await assert.rejects(other.downloadArtifact(briefing.id), { status: 404 });
    const published = await owner.publishArtifact(briefing.id);
    assert.equal(published.published, true);
    assert.deepEqual(await owner.publishArtifact(briefing.id), published);
    const readable = await other.downloadArtifact(briefing.id);
    assert.equal(readable.headers.get("content-type")?.split(";")[0], "text/markdown");
    assert.ok(await readable.text() === approval.parameters.text, "Published bytes do not match the approved briefing");
    return { final, briefing };
  }

  diagnostics.stage("review-briefing-with-takeover");
  const { briefing } = await acceptReport(parent.id, childId, artifact, true);
  const reviewReceipt = requests.map((body) => toolResponse(body, "computer_browser_input", (content) => content.includes('"tab_id"'))).find(Boolean);
  const { tab_id: reviewTab } = JSON.parse(reviewReceipt.content);
  const reviewerTabs = JSON.parse(await backend.browser(beta.id, { operation: "tabs" }));
  assert(reviewerTabs.some(({ tab_id }) => tab_id === reviewTab));
  assert.match(await backend.browser(alpha.id, { operation: "inspect", tab_id: reviewTab }), /Tab unavailable/);
  assert.match(await backend.browser(beta.id, { operation: "click", tab_id: reviewTab, expected_url: reviewUrl,
    role: "button", name: "Confirm review" }), /tab navigated/);
  const path = `/tmp/hyperbot-inputs/${childId}/${artifact.id}/report.bin`;
  assert(cloud ? requests.some((body) => toolResponse(body, "computer_stage_artifact", (content) => content.endsWith(path)))
    : staged?.endsWith(path));
  assert.match(await docker("exec", second, "sha256sum", path), new RegExp(`^${hash} `));
  assert.equal(await docker("exec", second, "stat", "-c", "%a", path), "400");
  await assert.rejects(docker("exec", first, "test", "-e", path));
  await assert.rejects(backend.exportFile(beta.id, "Downloads/report.bin"));

  const fixtureFile = "/home/desktop/.hyperbot/fixture-private";
  await docker("exec", first, "python3", "-c", `from pathlib import Path
Path(${JSON.stringify(fixtureFile)}).write_text("fixture")
Path("/home/desktop/Downloads/outside-link").symlink_to(${JSON.stringify(fixtureFile)})
Path("/home/desktop/Downloads/outside-dir").symlink_to("/home/desktop/.hyperbot")
with Path("/home/desktop/Downloads/large.bin").open("wb") as f: f.truncate(8388609)
Path("/home/desktop/Downloads/report.crdownload").write_text("unfinished")`);
  for (const invalid of ["Downloads/../.hyperbot/fixture-private", "Downloads/outside-link", "Downloads/outside-dir/fixture-private",
    "Downloads/large.bin", "Downloads/report.crdownload"]) {
    await assert.rejects(backend.exportFile(alpha.id, invalid));
  }
  await owner.publishArtifact(artifact.id);
  const response = await other.downloadArtifact(artifact.id);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.deepEqual((await other.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot")
    .map(({ authorId, runId }) => [authorId, runId]), [[reviewer.id, childId]]);
  await expectComposioDuplicate();
  assert.equal((await owner.groupChat(group.id)).runs.length, 2);

  const replay = [];
  assert(Number.isSafeInteger(reconnectFrom));
  for await (const event of other.groupEvents(group.id, reconnectFrom, AbortSignal.timeout(10_000))) {
    replay.push(event);
    if (event.type === "group.message.created" && event.message.artifacts?.some(({ id }) => id === briefing.id)) break;
  }
  assert(replay.every(({ id }) => id > reconnectFrom));
  assert.equal(new Set(replay.map(({ id }) => id)).size, replay.length);
  assert.equal(replay.filter((event) => event.type === "group.run.state_changed"
    && event.run.id === childId && event.run.parentRunId === parent.id && event.run.state === "succeeded").length, 1);
  assert.equal(replay.filter((event) => event.type === "group.message.created"
    && event.message.authorId === reviewer.id && event.message.runId === childId).length, 1);
  assert.equal(replay.filter((event) => event.type === "group.artifact.published" && event.artifact.id === briefing.id).length, 1);
  const quote = await other.postGroupMessage(group.id, { input: "Reference the delivered briefing.", artifactIds: [briefing.id] }, randomUUID());
  assert.deepEqual(quote.runs, []);
  assert.deepEqual(quote.message.artifacts?.map(({ id }) => id), [briefing.id]);

  const handback = requests.find((body) => toolResponse(body, "computer_request_takeover",
    (content) => content.includes("The user handed the computer back") && content.includes("computer_read_window")));
  assert(handback, "The Worker did not resume the Agent Core execution after handback");
  assert.doesNotMatch(JSON.stringify(handback.messages), /data:image\/png;base64,/);
  diagnostics.stage("deliver-weekday-briefing");
  download = { path: "scheduled-download", name: "scheduled-report.bin" };
  now += 60_000;
  let occurrence;
  await eventually("Weekday automation did not enqueue its run", async () => {
    [occurrence] = await owner.scheduleHistory(schedule.id);
    return occurrence?.status === "enqueued";
  });
  async function completeRerun(runId, triggerSource) {
    const approval = await approveFor(runId, "computer_export_file");
    assert.deepEqual(approval.parameters, { path: `Downloads/${download.name}` });
    await verifyDownload(download.name);
    await owner.resolveAction(approval.id, { decision: "approve" });
    const reviewId = await handoffOf(runId);
    const [file] = await owner.listArtifacts(runId);
    assert.equal(file.name, download.name);
    const { final } = await acceptReport(runId, reviewId, file);
    assert.deepEqual([final.triggerSource, final.groupId], [triggerSource, group.id]);
    assert(cloud ? requests.some((body) => toolResponse(body, "computer_stage_artifact", (content) => content.includes(reviewId)))
      : staged?.includes(reviewId));
    return reviewId;
  }
  const nextChild = await completeRerun(occurrence.runId, "schedule");

  diagnostics.stage("deliver-webhook-briefing");
  download = { path: "webhook-download", name: "webhook-report.bin" };
  const webhookBody = JSON.stringify({ message: "Report available from a generic webhook" });
  const genericId = "fixture-generic-report";
  function sendGeneric(valid = true) {
    return fetch(new URL(`/v1/hooks/${webhook.rule.id}`, address), { method: "POST", body: webhookBody, headers: {
      "content-type": "application/json", "x-hyperbot-event-id": genericId,
      authorization: `Bearer ${valid ? webhook.secret : "0".repeat(64)}`,
    } });
  }
  assert.equal((await sendGeneric(false)).status, 401);
  const generic = await sendGeneric();
  assert.equal(generic.status, 202);
  const { runId: genericRunId } = await generic.json();
  const genericChild = await completeRerun(genericRunId, "webhook");
  const genericReplay = await sendGeneric();
  assert.equal(genericReplay.status, 200);
  assert.deepEqual(await genericReplay.json(), { runId: genericRunId, duplicate: true });
  assert.deepEqual((await other.listGroupMessages(group.id)).filter(({ authorKind }) => authorKind === "bot")
    .map(({ authorId, runId }) => [authorId, runId]), [[reviewer.id, childId], [reviewer.id, nextChild], [reviewer.id, genericChild]]);
  assert.equal((await owner.groupChat(group.id)).runs.length, 6);
  const reviewContexts = requests.flatMap(({ messages, tools }) => {
    if (tools?.some(({ function: tool }) => tool.name === "delegate")) return [];
    return messages.filter(({ role, content }) => role === "user" && typeof content === "string"
      && content.includes('"input_artifacts"')).map(({ content }) => JSON.parse(content));
  });
  assert.equal(new Set(reviewContexts.map(({ input_artifacts: [file] }) => file.id)).size, 3);
  assert(reviewContexts.every(({ handoff }) => handoff.fromBotId === scout.id));
  assert(reviewContexts.every(({ bot_notes }) => bot_notes.includes(reportPreference)));
  assert(reviewContexts.every(({ bot_notes }) => !bot_notes.includes(privateNote) && !bot_notes.includes(scoutNote)));

  if (cloud) {
    assert(forwardedCompletions > 0 && repositoryReads.length >= 3 && repositoryReads.every((name) => name === repository.repo));
    await writePerformanceReport(`test-results/performance/${groupReportName}.json`, {
      model: cloud.model, endpointType: cloud.endpointType,
      triggerSource: liveBriefing ? "composio-realtime-github-commit" : "signed-fixture-event",
      repositorySource: connection ? "composio-read-only" : "fixture",
      webhook: "locally-signed-v3", triggerReceivedMs,
      providerCompletions: forwardedCompletions, connectorReads: repositoryReads.length,
      rootRuns: [parent.id, occurrence.runId, genericRunId],
      childRuns: [childId, nextChild, genericChild],
      completedMs: Math.round(performance.now() - startedAt),
    });
  } else {
    diagnostics.stage("verify-standalone-artifact-input");
    assert.deepEqual(repositoryReads, [repository.repo, repository.repo, repository.repo]);
    const standalone = await owner.createRun(reviewer.id, standaloneInput, randomUUID(), { artifactIds: [artifact.id] });
    assert.deepEqual([standalone.conversationId, standalone.groupId], [null, null]);
    const importApproval = await approveFor(standalone.id, "computer_stage_artifact");
    assert.deepEqual(importApproval.parameters, { artifact_id: artifact.id });
    const stagedPath = `/tmp/hyperbot-inputs/${standalone.id}/${artifact.id}/report.bin`;
    await assert.rejects(docker("exec", second, "test", "-e", stagedPath));
    await owner.resolveAction(importApproval.id, { decision: "approve" });
    assert.equal((await owner.waitForRun(standalone.id, undefined, AbortSignal.timeout(stageTimeout))).output, "The standalone task retrieved the report attachment.");
    assert.match(await docker("exec", second, "sha256sum", stagedPath), new RegExp(`^${hash} `));
    assert.equal(await docker("exec", second, "stat", "-c", "%a", stagedPath), "400");
    await assert.rejects(docker("exec", first, "test", "-e", stagedPath));
  }
  diagnostics.stage("complete");
});
