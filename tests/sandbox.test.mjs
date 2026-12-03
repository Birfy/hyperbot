import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../packages/core/dist/index.js";
import { persistenceServices } from "../packages/persistence/dist/index.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import {
  dockerPythonSandboxPlugin, sandboxRunnerService, sandboxToolsPlugin,
} from "../packages/sandbox/dist/index.js";

const csv = Buffer.from("value\n3\n7\n");
const scope = { runId: "run", signal: AbortSignal.timeout(25_000) };
const input = "attached";
const generated = { id: "generated", name: "batch.dat", size: 9 * 1024 * 1024 };
const oversize = { id: "oversize", name: "too-large.dat", size: 16 * 1024 * 1024 + 1 };
const storageWithHistory = (completedResultsWithArgument = () => []) => ({
  id: "sandbox-test-storage", version: "1",
  provides: [persistenceServices.store, persistenceServices.artifacts],
  activate(host) {
    host.provide(persistenceServices.store, {
      authorizedInputArtifacts: (id) => id === scope.runId ? [{ id: input, name: "values.csv", size: csv.length }] : [],
      tools: {
        completedResultsWithArgument,
        artifacts: id => id === scope.runId ? [generated, oversize] : [],
        readContent: (_, file) => file.id === generated.id ? Buffer.alloc(file.size, 65) : csv,
      },
    });
    host.provide(persistenceServices.artifacts, {});
  },
});
const storage = storageWithHistory();

async function provider(t, backend) {
  const host = await activatePlugins([storage, backend, sandboxToolsPlugin()]);
  t.after(() => host.close());
  return host.collect(toolServices.registered)[0].value;
}

test("the application profile composes an installed sandbox with either runner", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-sandbox-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const docker = join(directory, "docker");
  await writeFile(docker, `#!/bin/sh
[ "$#" -eq 5 ] && [ "$1 $2 $3 $4 $5" = "image inspect --format {{.Id}} hyperbot-sandbox:python3.12" ] || exit 1
printf '%s\n' 'sha256:${"a".repeat(64)}'
`, { mode: 0o700 });
  const custom = {
    id: "custom-sandbox", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, { id: "custom-sandbox",
        async run() { return { status: "completed", exitCode: 0, stdout: "", stderr: "" }; } });
    },
  };
  const options = { database: ":memory:", profile: "application", worker: { url: "http://127.0.0.1:1", token: "fixture" } };
  const cases = [
    { dockerCommand: docker, plugins: [], runner: "docker-task-sandbox", tools: ["sandbox_python", "sandbox_bash"] },
    { dockerCommand: join(directory, "missing-docker"), plugins: [custom], runner: custom.id, tools: ["sandbox_python"] },
    { dockerCommand: join(directory, "missing-docker"), plugins: [], runner: undefined, tools: [] },
  ];
  for (const { dockerCommand, plugins, runner, tools } of cases) {
    const { host } = await activateHyperbotProfile({ ...options, plugins, env: { HYPERBOT_DOCKER_COMMAND: dockerCommand } });
    try {
      assert.equal(host.provider(sandboxRunnerService)?.id, runner);
      const provided = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "task-sandbox-tools");
      assert.deepEqual(provided?.value.definitions(scope).map(({ definition }) => definition.name) ?? [], tools);
    } finally { await host.close(); }
  }
});

test("sandbox tools stage only authorized input, and file delivery uses a write tool", async t => {
  const seen = [];
  const runner = {
    id: "sandbox-fixture", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "sandbox-fixture",
        async run(request) {
          seen.push(request);
          return { status: "completed", exitCode: 0, stdout: "10", stderr: "",
            ...(request.output && { file: Buffer.from("answer").toString("base64") }) };
        },
      });
    },
  };
  const tools = await provider(t, runner);
  const denied = await tools.execute("sandbox_python", { code: "print(10)", artifact_ids: ["other-run"] }, scope);
  assert.equal(JSON.parse(denied.content).status, "input_unavailable_or_too_large");
  for (const [id, runId] of [[oversize.id, scope.runId], [generated.id, "other-run"]]) {
    const reply = await tools.execute("sandbox_python", { code: "pass", artifact_ids: [id] }, { ...scope, runId });
    assert.equal(JSON.parse(reply.content).status, "input_unavailable_or_too_large");
  }
  assert.equal(seen.length, 0);
  const result = await tools.execute("sandbox_python", { code: "print(10)", artifact_ids: [input] }, scope);
  assert.equal(JSON.parse(result.content).stdout, "10");
  assert.equal(seen[0].inputs[0].name, "1-values.csv");
  assert.deepEqual(Buffer.from(seen[0].inputs[0].data, "base64"), csv);
  assert.equal(result.artifact, undefined);
  const local = await tools.execute("sandbox_python", { code: "save()", intermediate_filename: "crop.png" }, scope);
  assert.equal(local.artifact.intermediate, true);
  assert.equal(local.artifact.name, "crop.png");
  assert.equal(JSON.parse((await tools.execute("sandbox_python", { code: "save()", intermediate_filename: "../bad" }, scope)).content).status, "invalid_request");
  assert.equal(tools.definitions().find(tool => tool.name === "sandbox_python_file").effect, "write");
  const exported = await tools.execute("sandbox_python_file", { code: "save()", filename: "result.txt" }, scope);
  assert.equal(exported.artifact.name, "result.txt");
  assert.equal(exported.artifact.intermediate, true);
  assert.equal(tools.producesIntermediate("sandbox_python_file", {}), true);
  assert.equal(tools.producesIntermediate("sandbox_python_file", { delivery: "conversation" }), false);
  assert.equal(Buffer.from(exported.artifact.bytes).toString(), "answer");
});

test("sandbox rejects malformed input and never publishes failed, missing or excessive output", async t => {
  const calls = [];
  const runner = {
    id: "sandbox-limit-fixture", version: "1", provides: [sandboxRunnerService],
    activate(host) {
      host.provide(sandboxRunnerService, {
        id: "sandbox-limit-fixture",
        async run({ code }) {
          calls.push(code);
          if (code === "unavailable") throw new Error("backend failed");
          const failed = code === "failed";
          const file = code === "excessive" ? Buffer.alloc(256 * 1024 + 1).toString("base64") : undefined;
          const status = code === "timeout" ? "timed_out" : code === "no-package" ? "package_install_failed" : "completed";
          return { status, exitCode: failed ? 1 : status === "completed" ? 0 : null, stdout: "", stderr: "", file };
        },
      });
    },
  };
  const tools = await provider(t, runner);
  const check = async (name, params, expected) => {
    const result = await tools.execute(name, params, scope);
    const receipt = JSON.parse(result.content);
    assert.equal(receipt.status, expected);
    assert.match(receipt.next, /\S/);
    assert(!result.content.includes("backend failed"));
    assert.equal(result.artifact, undefined);
  };
  await check("sandbox_python", { code: 123 }, "invalid_request");
  await check("sandbox_python", { code: "x".repeat(12_001) }, "invalid_request");
  await check("sandbox_python", { code: "x", artifact_ids: [input, input] }, "invalid_artifact_ids");
  await check("sandbox_python_file", { code: "x", filename: "../out" }, "invalid_request");
  assert.deepEqual(calls, []);
  for (const [code, status] of [["failed", "completed"], ["missing", "output_unavailable"], ["excessive", "output_too_large"],
    ["timeout", "timed_out"], ["no-package", "package_install_failed"], ["unavailable", "sandbox_unavailable"]]) {
    await check("sandbox_python_file", { code, filename: "result.txt" }, status);
  }
  await assert.rejects(() => tools.execute("sandbox_python", { code: "must not run" },
    { ...scope, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert(!calls.includes("must not run"));
});

test("a real isolated Python container calculates from an uploaded CSV and returns a file", {
  timeout: 55_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND,
  }));
  const result = await tools.execute("sandbox_python_file", { artifact_ids: [input], filename: "report.txt", code: [
    "from pathlib import Path",
    "import csv",
    "with Path('inputs/1-values.csv').open() as source:",
    "    total = sum(int(row['value']) for row in csv.DictReader(source))",
    "print(total)",
    "Path('output/report.txt').write_text(str(total))",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(40_000) });
  assert.equal(JSON.parse(result.content).stdout.trim(), "10");
  assert.equal(Buffer.from(result.artifact.bytes).toString(), "10");
  const sameRun = await tools.execute("sandbox_bash", { artifact_ids: [generated.id], code:
    'python3 -c \'from pathlib import Path; print(Path("inputs/1-batch.dat").stat().st_size)\'' },
  { ...scope, signal: AbortSignal.timeout(40_000) });
  assert.equal(JSON.parse(sameRun.content).stdout.trim(), String(generated.size));
  const noFile = await tools.execute("sandbox_python_file", { filename: "report.txt", code: [
    "from pathlib import Path", "import os",
    "assert os.geteuid() != 0",
    "assert set(os.listdir('/sys/class/net')) <= {'lo'}",
    "Path('output/report.txt').symlink_to('/etc/hostname')",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(40_000) });
  assert.equal(noFile.artifact, undefined);
  assert.notEqual(JSON.parse(noFile.content).status, "sandbox_unavailable");
});

test("default sandbox tools run Bash with a scoped file and no desktop or network", {
  timeout: 45_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const host = await activatePlugins([storage, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND,
  }), sandboxToolsPlugin({ defaultReadTools: true })]);
  t.after(() => host.close());
  const scoped = host.collect(toolServices.scoped)[0].value;
  const tools = scoped.definitions(scope);
  assert.deepEqual(tools.map(({ definition }) => definition.name), ["sandbox_python", "sandbox_bash"]);
  const shell = tools.find(({ definition }) => definition.name === "sandbox_bash");
  const result = await scoped.execute(shell, { artifact_ids: [input], code:
    'set -eu\n[[ $EUID -ne 0 && ! -e /sys/class/net/eth0 ]]\nawk -F, \'NR>1 {s+=$1} END {print s}\' inputs/1-values.csv',
  }, { ...scope, signal: AbortSignal.timeout(35_000) });
  assert.equal(JSON.parse(result.content).exitCode, 0);
  assert.equal(JSON.parse(result.content).stdout.trim(), "10");
});

test("the default offline Bash image provides curl for staged files and reports network failures", {
  timeout: 45_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({ cli: process.env.HYPERBOT_DOCKER_COMMAND }));
  const execute = async code => JSON.parse((await tools.execute("sandbox_bash", {
    code, artifact_ids: [input],
  }, { ...scope, signal: AbortSignal.timeout(35_000) })).content);
  const local = await execute('curl --silent --show-error "file://$PWD/inputs/1-values.csv"');
  assert.equal(local.exitCode, 0, local.stderr);
  assert.equal(local.stdout, csv.toString());
  const remote = await execute("set -o pipefail\ncurl -sS --max-time 2 http://192.0.2.1/ | head -c 100");
  assert.equal(remote.exitCode, 7, remote.stderr);
  assert.match(remote.stderr, /curl: \(7\)/);
});

test("the Bot can request Debian tools and Python wheels for offline calculations", {
  timeout: 240_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const receipts = new Map();
  const state = storageWithHistory(runId => receipts.get(runId) ?? []);
  const host = await activatePlugins([state, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND,
  }), sandboxToolsPlugin({ defaultReadTools: true })]);
  t.after(() => host.close());
  const scoped = host.collect(toolServices.scoped)[0].value;
  const offers = scoped.definitions(scope);
  const execute = async (name, parameters, runId = scope.runId) => {
    const offer = offers.find(tool => tool.definition.name === name);
    const { content } = await scoped.execute(offer, parameters, {
      ...scope, runId, signal: AbortSignal.timeout(145_000),
    });
    if (parameters.packages) receipts.set(runId, [content, ...(receipts.get(runId) ?? [])]);
    return JSON.parse(content);
  };
  const packages = { apt: ["tree"], pip: ["six==1.17.0"] };
  const tools = await execute("sandbox_bash", { packages, artifact_ids: [input],
    code: 'set -eu\nfor tool in jq rg unzip zip sqlite3 file pdftotext; do command -v "$tool" >/dev/null; done\ntree -i inputs' });
  assert.equal(tools.exitCode, 0, tools.stderr);
  assert.match(tools.stdout, /1-values.csv/);
  const python = await execute("sandbox_python", { code:
    'import os, six\nassert set(os.listdir("/sys/class/net")) == {"lo"}\nprint(six.__version__)' });
  assert.equal(python.exitCode, 0, python.stderr);
  assert.equal(python.stdout.trim(), "1.17.0");
  const invalid = await execute("sandbox_bash", { packages: { apt: ["tree; exit 0"] }, code: "echo ran" });
  assert.equal(invalid.status, "invalid_packages");
  const missing = await execute("sandbox_bash", { packages: { apt: ["hyperbot-no-such-fixture-package"] }, code: "echo ran" });
  assert.equal(missing.status, "package_install_failed");
  assert.match(missing.stderr, /hyperbot-no-such-fixture-package/);
  assert.equal(missing.stdout, "");
  const recovered = await execute("sandbox_python", { code: "import six; print(six.__version__)" });
  assert.equal(recovered.stdout.trim(), "1.17.0");
  const fresh = await execute("sandbox_bash", { code: "command -v tree" }, "fresh-run");
  assert.notEqual(fresh.exitCode, 0);
});

test("intermediate artifacts stay within the task through delivery and lookup", async t => {
  const { Store } = await import("../packages/persistence/dist/store.js");
  const store = new Store(":memory:");
  t.after(() => store.close());
  const run = name => store.enqueue(store.createBot(name, "Check the file").id, null, "task", crypto.randomUUID()).run;
  const mine = run("Scout"), other = run("Review");
  const id = crypto.randomUUID();
  store.tools.registerArtifact({ id, runId: mine.id, name: "crop.png", mediaType: "image/png", size: 9,
    createdAt: new Date().toISOString(), intermediate: true });
  assert.equal(store.tools.artifacts(mine.id, true, true)[0].id, id);
  assert.deepEqual(store.tools.artifacts(other.id, true, true), []);
  assert.deepEqual(store.tools.artifacts(mine.id, true), []);
  assert.equal(store.tools.artifact(id), undefined);
  assert.equal(store.tools.publishArtifact(id), false);
});

test("a real sandbox returns a large private photo and reports the decoded limit for an oversized PNG", {
  timeout: 100_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({ cli: process.env.HYPERBOT_DOCKER_COMMAND }));
  const run = async n => tools.execute("sandbox_python_file", { filename: "crop.png", code: [
    "import os, struct, zlib",
    "from pathlib import Path",
    "n = " + n,
    "def chunk(tag, data):",
    "    return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag+data))",
    "pixels = b''.join(b'\\x00' + os.urandom(3*n) for _ in range(n))",
    "header = struct.pack('>IIBBBBB', n, n, 8, 2, 0, 0, 0)",
    "Path('output/crop.png').write_bytes(bytes.fromhex('89504e470d0a1a0a') + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b''))",
  ].join("\n") }, { ...scope, signal: AbortSignal.timeout(40_000) });
  const image = await run(750);
  assert.ok(image.artifact, image.content);
  assert.equal(image.artifact.mediaType, "image/png");
  assert.equal(image.artifact.intermediate, true);
  assert(image.artifact.bytes.byteLength > 1024*1024);
  const large = await run(1750);
  assert.equal(large.artifact, undefined);
  const receipt = JSON.parse(large.content);
  assert.equal(receipt.status, "output_too_large");
  assert.equal(receipt.limit_bytes, 8*1024*1024);
  assert(receipt.size_bytes > receipt.limit_bytes);
});
