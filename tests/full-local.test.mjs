import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import test from "node:test";
import { toolServices } from "../packages/core/dist/index.js";
import { activateHyperbotProfile } from "../packages/platform/dist/index.js";
import { loadProfile } from "../packages/platform/dist/profile.js";
import { HyperbotClient } from "../packages/sdk/dist/index.js";
import { fullLocalTools, openFullLocalBot } from "../examples/full-local-profile.mjs";
import { modelReply } from "./support/openai.mjs";
import { start } from "./support/process.mjs";

const fullProfile = resolve("examples/full-local.profile.json");


test("full-local profile offers local_bash without a Docker sandbox image", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-full-local-bash-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { host } = await activateHyperbotProfile({
    database: ":memory:",
    profile: fullProfile,
    worker: { url: "http://127.0.0.1:1", token: "fixture" },
    env: {
      HYPERBOT_DOCKER_COMMAND: join(directory, "missing-docker"),
      HYPERBOT_LOCAL_WORKSPACE: directory,
      DEEPSEEK_API_KEY: "fixture-search-key",
    },
  });
  t.after(() => host.close());
  const local = host.collect(toolServices.scoped).find(({ owner }) => owner.id === "local-bash-tools");
  assert.ok(local, "local_bash plugin should load without Docker");
  assert.deepEqual(local.value.definitions({}).map(({ definition }) => definition.name), ["local_bash"]);
});

test("the full-local profile loads the bundled extension module", async () => {
  const profile = await loadProfile({ HYPERBOT_PROFILE: fullProfile });
  assert.equal(profile.extensions.length, 1);
  assert.match(profile.extensions[0], /full-local-plugin\.mjs$/);
  assert.ok(profile.features.enabled("group-chat"));
});

test("full-local startup enables web research tools on the launcher Bot", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-full-local-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    modelReply(response, body, { role: "assistant", content: "Full local fixture." }, {
      id: randomUUID(), model: "full-local-fixture",
    });
  });
  await new Promise((resolveListen) => model.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => model.close(resolveClose)));

  const workerToken = randomUUID();
  const worker = await start(t, process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
    "packages/agent-core/worker/worker.py", {
      HYPERBOT_WORKER_PORT: "0", HYPERBOT_WORKER_TOKEN: workerToken,
      HYPERBOT_MODEL: "full-local-fixture",
      HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
      HYPERBOT_MODEL_KEY: "fixture",
    }, "Hyperbot worker listening at ");

  const apiToken = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const server = await start(t, process.execPath, "apps/server/dist/main.js", {
    HYPERBOT_PORT: "0",
    HYPERBOT_DB: join(directory, "state.sqlite"),
    HYPERBOT_API_TOKEN: apiToken,
    HYPERBOT_WORKER_TOKEN: workerToken,
    HYPERBOT_WORKER_URL: worker.address,
    HYPERBOT_PROFILE: fullProfile,
    HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_DESKTOP_IMAGE: "",
    DEEPSEEK_API_KEY: "fixture-search-key",
  }, "Hyperbot API listening at ");

  const client = new HyperbotClient(server.address, apiToken);
  const caps = await client.capabilities();
  assert.ok(caps.botTools?.includes("web_search"), "web_search should be registered");
  assert.ok(caps.botTools?.includes("fetch_webpage"), "fetch_webpage should be registered");
  assert.ok(caps.botTools?.includes("generate_pptx"), "generate_pptx should be registered");
  // computer_shell appears in botTools only when a desktop backend is configured.

  const bot = await openFullLocalBot(client);
  const again = await openFullLocalBot(client);
  assert.equal(again.id, bot.id);

  const enabled = new Set((await client.listBotTools(bot.id)).filter((tool) => tool.enabled).map((tool) => tool.name));
  for (const name of ["web_search", "fetch_webpage", "generate_pptx", "ask_user"]) {
    assert.ok(enabled.has(name), `expected ${name} enabled`);
  }
  for (const name of fullLocalTools) {
    if (caps.botTools?.includes(name)) assert.ok(enabled.has(name), `preferred tool ${name} should be enabled`);
  }
});

test("pnpm full starts API, Worker, and Chat with the full-local profile", { timeout: 90_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hyperbot-full-serve-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const model = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    modelReply(response, body, { role: "assistant", content: "Launcher fixture." }, {
      id: randomUUID(), model: "full-serve-fixture",
    });
  });
  await new Promise((resolveListen) => model.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => model.close(resolveClose)));

  const env = {
    HYPERBOT_FULL_DIR: directory,
    HYPERBOT_PERSONAL_DIR: directory,
    HYPERBOT_MODEL: "full-serve-fixture",
    HYPERBOT_MODEL_URL: `http://127.0.0.1:${model.address().port}/v1`,
    HYPERBOT_MODEL_KEY: "fixture",
    HYPERBOT_CHAT_PORT: "0",
    HYPERBOT_API_URL: "",
    HYPERBOT_API_TOKEN: "",
    HYPERBOT_CHAT_CREDENTIAL: "",
    HYPERBOT_CHAT_ACCESS_KEY: "",
    HYPERBOT_BOT_ID: "",
    HYPERBOT_COMPOSIO_API_KEY: "",
    HYPERBOT_COMPOSIO_TOOLKITS: "",
    HYPERBOT_DESKTOP_IMAGE: "",
    DEEPSEEK_API_KEY: "fixture-search-key",
    HYPERBOT_PYTHON: process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python",
  };
  // The headless CI job runs `pnpm build` but not `pnpm build:chat`; build Chat here when it is missing.
  if (!existsSync("apps/chat/dist/main.js")) {
    // --force: a stale tsbuildinfo must not make tsc skip emitting the missing dist.
    // Call tsc directly: under CI=true, pnpm may reinstall in production mode and drop dev dependencies.
    await promisify(execFile)(process.execPath, ["node_modules/typescript/bin/tsc", "-b", "apps/chat", "--force"], { timeout: 120_000 });
  }
  const launcher = await start(t, process.execPath, "examples/full-local-server.mjs", env,
    "Hyperbot full local ready at ");
  assert.match(launcher.address, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);

  const session = JSON.parse(await readFile(join(directory, "session.json"), "utf8"));
  assert.equal(session.baseUrl, launcher.address);
  assert.match(session.chatUrl, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
  assert.ok(session.chatAccessKey.length >= 24);

  const client = new HyperbotClient(session.baseUrl, session.token);
  const tools = await client.listBotTools(session.botId);
  const enabled = new Set(tools.filter((tool) => tool.enabled).map((tool) => tool.name));
  assert.ok(enabled.has("web_search"));
  assert.ok(enabled.has("fetch_webpage"));

  const chatPage = await fetch(session.chatUrl);
  assert.equal(chatPage.status, 200);
});
