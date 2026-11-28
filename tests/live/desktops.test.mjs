import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { createApi } from "../../apps/server/dist/api.js";
import { ComputerManager } from "../../apps/server/dist/computers.js";
import { DockerComputerBackend } from "../../apps/server/dist/docker-computer.js";
import { WorkerRuntime } from "../../apps/server/dist/runtime.js";
import { Store } from "../../apps/server/dist/store.js";
import { KeywordMemories, RecentTurns } from "../../packages/core/dist/index.js";
import { HyperbotClient } from "../../packages/sdk/dist/index.js";
import { modelReply } from "../support/openai.mjs";
import { start } from "../support/process.mjs";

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
        if path == "/download":
            data = bytes(range(256)) * 513
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="report.bin"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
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
    try { await app.close(); } finally { await Promise.all(names.map(cleanDesktop)); }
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

test("Agent Core exports a real Chromium download and hands it to a separate Bot desktop", { timeout: 120_000 }, async (t) => {
  let reviewerId;
  let staged;
  const requests = [];
  const model = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const tools = new Set(body.tools?.map(({ function: tool }) => tool.name));
    const results = new Map(body.messages.filter(({ role }) => role === "tool").map(({ tool_call_id, content }) => [tool_call_id, content]));
    const call = (id, name, args) => ({ role: "assistant", content: null, tool_calls: [
      { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ] });
    let reply;
    if (tools.has("delegate")) {
      if (!results.has("download")) reply = call("download", "computer_input", { type: "open_url", url: `${fixtureUrl}/download` });
      else if (!results.has("export")) reply = call("export", "computer_export_file", { path: "Downloads/report.bin" });
      else reply = call("delegate", "delegate", { bot_id: reviewerId, instruction: "在接手电脑上准备附件", summary: "已下载二进制报告",
        artifact_ids: [results.get("export").match(/Artifact ID: ([a-f0-9-]{36})/)?.[1]] });
    } else if (!results.has("stage")) {
      const input = body.messages.findLast(({ role, content }) => role === "user" && content.includes("input_artifacts")).content;
      const { input_artifacts: [file] } = JSON.parse(input);
      reply = call("stage", "computer_stage_artifact", { artifact_id: file.id });
    } else {
      staged = results.get("stage");
      reply = { role: "assistant", content: "接手 Bot 的电脑已准备好附件。" };
    }
    modelReply(response, body, reply, { id: `desktop-file-${requests.length}`, model: "desktop-file-fixture" });
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => model.close(resolve)));
  const workerToken = "desktop-file-worker-test-token";
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python", "workers/agent/worker.py", {
    HYPERBOT_WORKER_TOKEN: workerToken, HYPERBOT_WORKER_PORT: "0", HYPERBOT_MODEL: "desktop-file-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`, HYPERBOT_MODEL_KEY: "fixture-key",
  }, "Hyperbot worker listening at ");
  const store = new Store(":memory:");
  const backend = new DockerComputerBackend(image, cli);
  const api = createApi({
    store, token: accessToken, runtime: new WorkerRuntime(new URL(worker.address), workerToken),
    computers: new ComputerManager(store, backend), memories: store, compressor: new RecentTurns(), retriever: new KeywordMemories(),
  });
  const names = [];
  t.after(async () => {
    try { await api.close(); } finally { await Promise.all(names.map(cleanDesktop)); }
  });
  const address = await api.listen({ port: 0, host: "127.0.0.1" });
  const owner = new HyperbotClient(address, accessToken);
  const scout = await owner.createBot("Scout", "Download and export the report.");
  const reviewer = await owner.createBot("Reviewer", "Stage the selected input artifact.");
  reviewerId = reviewer.id;
  const [alpha, beta] = await Promise.all([scout, reviewer].map(({ id }) => owner.botComputer(id)));
  names.push(...[alpha, beta].map(({ id }) => `hyperbot-computer-${id}`));
  const [first, second] = names;
  await owner.wakeComputer(scout.id);
  await startFixture(first);
  const group = await owner.createGroup("Artifact handoff");
  for (const bot of [scout, reviewer]) await owner.addGroupMember(group.id, "bot", bot.id);
  const viewer = await owner.createUser("Viewer");
  const reader = await owner.createApplication("Group viewer", ["groups"]);
  const other = new HyperbotClient(address, await owner.issueAppCredential(reader.id, viewer.id));
  await owner.addGroupMember(group.id, "user", viewer.id);
  await owner.setBotTool(scout.id, "computer_input", true);
  await owner.setBotTool(scout.id, "computer_export_file", true);
  await owner.setBotTool(reviewer.id, "computer_stage_artifact", true);
  const { runs: [parent] } = await owner.postGroupMessage(group.id, {
    input: "下载并交给审阅 Bot", mentionedBotIds: [scout.id], handoffBotId: reviewer.id,
  }, randomUUID());
  let approval;
  await eventually("The first Bot did not request desktop export approval", async () => {
    [approval] = await owner.listActions(parent.id);
    return approval?.toolName === "computer_export_file";
  });
  assert.deepEqual(approval.parameters, { path: "Downloads/report.bin" });
  await assert.rejects(other.resolveAction(approval.id, { decision: "approve" }), { status: 404 });
  assert.deepEqual(await owner.listArtifacts(parent.id), []);
  const bytes = Buffer.alloc(256 * 513);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index % 256;
  const hash = createHash("sha256").update(bytes).digest("hex");
  await eventually("Chromium did not save the attachment", async () => {
    const result = await docker("exec", first, "sha256sum", "/home/desktop/Downloads/report.bin").catch(() => "");
    return result.startsWith(hash);
  });
  await owner.resolveAction(approval.id, { decision: "approve" });
  let childId;
  await eventually("The reviewer did not receive the handoff", async () => {
    childId = (await owner.getRun(parent.id)).childRunId;
    return !!childId;
  });
  const [artifact] = await owner.listArtifacts(parent.id);
  assert.deepEqual([artifact.name, artifact.mediaType, artifact.size, artifact.published],
    ["report.bin", "application/octet-stream", bytes.length, false]);
  await assert.rejects(other.downloadArtifact(artifact.id), { status: 404 });
  assert.deepEqual(await other.listInputArtifacts(childId), []);
  let importApproval;
  await eventually("The reviewer did not request attachment approval", async () => {
    [importApproval] = await owner.listActions(childId);
    return importApproval?.toolName === "computer_stage_artifact";
  });
  assert.deepEqual(importApproval.parameters, { artifact_id: artifact.id });
  assert.deepEqual(importApproval.inputArtifact, { id: artifact.id, name: artifact.name });
  await owner.resolveAction(importApproval.id, { decision: "approve" });
  const final = await owner.waitForRun(parent.id, undefined, AbortSignal.timeout(25_000));
  assert.equal(final.state, "succeeded", worker.diagnostics());
  const path = `/tmp/hyperbot-inputs/${childId}/${artifact.id}/report.bin`;
  assert(staged?.endsWith(path));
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
});
