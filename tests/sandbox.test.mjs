import assert from "node:assert/strict";
import test from "node:test";
import { toolServices } from "../packages/core/dist/index.js";
import { persistenceServices } from "../packages/persistence/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import {
  dockerPythonSandboxPlugin, sandboxRunnerService, sandboxToolsPlugin,
} from "../packages/sandbox/dist/index.js";

const csv = Buffer.from("value\n3\n7\n");
const scope = { runId: "run", signal: AbortSignal.timeout(25_000) };
const input = "attached";
const storage = {
  id: "sandbox-test-storage", version: "1",
  provides: [persistenceServices.store, persistenceServices.artifacts],
  activate(host) {
    host.provide(persistenceServices.store, {
      authorizedInputArtifacts: (id) => id === scope.runId ? [{ id: input, name: "values.csv", size: csv.length }] : [],
      tools: { readContent: () => csv },
    });
    host.provide(persistenceServices.artifacts, {});
  },
};

async function provider(t, backend) {
  const host = await activatePlugins([storage, backend, sandboxToolsPlugin()]);
  t.after(() => host.close());
  return host.collect(toolServices.registered)[0].value;
}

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
  assert.equal(seen.length, 0);
  const result = await tools.execute("sandbox_python", { code: "print(10)", artifact_ids: [input] }, scope);
  assert.equal(JSON.parse(result.content).stdout, "10");
  assert.equal(seen[0].inputs[0].name, "1-values.csv");
  assert.deepEqual(Buffer.from(seen[0].inputs[0].data, "base64"), csv);
  assert.equal(result.artifact, undefined);
  assert.equal(tools.definitions().find(tool => tool.name === "sandbox_python_file").effect, "write");
  const exported = await tools.execute("sandbox_python_file", { code: "save()", filename: "result.txt" }, scope);
  assert.equal(exported.artifact.name, "result.txt");
  assert.equal(Buffer.from(exported.artifact.bytes).toString(), "answer");
});

test("a real isolated Python container calculates from an uploaded CSV and returns a file", {
  timeout: 55_000, skip: process.env.HYPERBOT_TEST_REAL_SANDBOX !== "1",
}, async t => {
  const tools = await provider(t, dockerPythonSandboxPlugin({
    cli: process.env.HYPERBOT_DOCKER_COMMAND, image: "python:3.12-slim-bookworm",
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
});
