import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toolServices } from "../packages/core/dist/index.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { activatePlugins } from "../packages/runtime/dist/index.js";
import {
  localBashToolsPlugin, runLocalBash, sandboxRunnerService, sandboxToolsPlugin,
} from "../packages/sandbox/dist/index.js";

test("local_bash confines workspace-write and fails closed when no runner", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "hyperbot-local-bash-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, "note.txt"), "from-workspace");
  // Not under tmpdir(): the bwrap runner mounts a tmpfs on /tmp, which would hide a leak written there.
  const outsideDir = await mkdtemp(join(process.cwd(), ".hyperbot-local-outside-"));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outside = join(outsideDir, "leak.txt");

  const ok = await runLocalBash({
    command: "cat note.txt && echo ok",
    workspaceRoot: workspace,
    mode: "workspace-write",
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(ok.status, "completed");
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /from-workspace/);
  assert.match(ok.stdout, /ok/);
  assert.ok(ok.enforcement === "full" || ok.enforcement === "partial");

  const leak = await runLocalBash({
    command: `echo leaked > ${JSON.stringify(outside)}; echo after`,
    workspaceRoot: workspace,
    mode: "workspace-write",
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(leak.status, "completed");
  await assert.rejects(() => readFile(outside, "utf8"));

  // Force an unusable platform through the shared provider internals when available.
  const { localSandbox } = await import("../packages/sandbox/upstream/dsh-local.mjs");
  const provider = await localSandbox();
  const previous = provider.internals;
  provider.internals = { platform: "aix" };
  provider.selectedRunner = undefined;
  t.after(() => {
    provider.internals = previous;
    provider.selectedRunner = undefined;
  });
  const denied = await runLocalBash({
    command: "echo should-not-run",
    workspaceRoot: workspace,
    mode: "read-only",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(denied.status, "sandbox_unavailable");
  assert.match(denied.stderr, /SANDBOX_UNAVAILABLE|no sandbox backend|refusing/i);
});

async function writeLocalBashProfile(directory) {
  const extension = join(directory, "local-bash-extension.mjs");
  await writeFile(extension, `
    import { localBashToolsPlugin } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "packages/sandbox/dist/index.js")).href)};
    export default { apiVersion: 1, id: "local-bash-example", version: "1", plugins: [localBashToolsPlugin()] };
  `);
  const profile = join(directory, "profile.json");
  await writeFile(profile, JSON.stringify({ base: "application", extensions: [extension] }));
  return profile;
}

test("local_bash is not offered by default profiles", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-local-default-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const profile of ["application", "personal", "minimal"]) {
    const { host } = await activateHyperbotProfile({
      database: ":memory:",
      profile,
      worker: { url: "http://127.0.0.1:1", token: "fixture" },
      env: { HYPERBOT_DOCKER_COMMAND: join(directory, "missing-docker"), HYPERBOT_LOCAL_WORKSPACE: directory },
    });
    t.after(() => host.close());
    const scopedLocal = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
    assert.equal(scopedLocal, undefined, `${profile} should not offer local_bash unless a profile extension opts in`);
  }
});

test("a profile extension registers local_bash without replacing the Docker sandbox tools", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-local-compose-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const docker = join(directory, "docker");
  await writeFile(docker, `#!/bin/sh
[ "$#" -eq 5 ] && [ "$1 $2 $3 $4 $5" = "image inspect --format {{.Id}} hyperbot-sandbox:python3.12" ] || exit 1
printf '%s\n' 'sha256:${"a".repeat(64)}'
`, { mode: 0o700 });

  const options = {
    database: ":memory:",
    profile: await writeLocalBashProfile(directory),
    worker: { url: "http://127.0.0.1:1", token: "fixture" },
    env: {
      HYPERBOT_DOCKER_COMMAND: docker,
      HYPERBOT_LOCAL_WORKSPACE: directory,
    },
  };
  const { host } = await activateHyperbotProfile(options);
  t.after(() => host.close());

  const scopedLocal = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
  assert.ok(scopedLocal);
  assert.deepEqual(scopedLocal.value.definitions().map(({ definition }) => definition.name), ["local_bash"]);
  assert.equal(scopedLocal.value.definitions()[0].definition.effect, "read");

  assert.equal(host.provider(sandboxRunnerService)?.id, "docker-task-sandbox");
  const scoped = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "task-sandbox-tools");
  assert.deepEqual(
    scoped?.value.definitions().map(({ definition }) => definition.name) ?? [],
    ["sandbox_python", "sandbox_bash"],
  );
});

test("local_bash plugin executes under the configured workspace", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "hyperbot-local-plugin-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, "marker.txt"), "plugin-ok");

  const host = await activatePlugins([localBashToolsPlugin({ workspaceRoot: workspace })]);
  t.after(() => host.close());
  const provider = host.collect(toolServices.scoped)[0].value;
  const offer = provider.definitions()[0];
  const reply = await provider.execute(offer, { command: "cat marker.txt" }, {
    runId: "run",
    signal: AbortSignal.timeout(20_000),
  });
  const body = JSON.parse(reply.content);
  assert.equal(body.status, "completed");
  assert.equal(body.exitCode, 0);
  assert.match(body.stdout, /plugin-ok/);
  assert.equal(body.mode, "workspace-write");
});
