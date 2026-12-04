import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { writeProfile } from "../../../tests/support/profiles.mjs";
import { nativeProduct, postFiles } from "./advanced-product-native-fixture.mjs";
import { approvalCard, browserHarness } from "./advanced-product-fixture.mjs";
import { finish, pendingAction } from "./advanced-sdk-fixture.mjs";

const exec = promisify(execFile);
const python = process.env.HYPERBOT_TEST_PYTHON ?? ".venv/bin/python";
const script = fileURLToPath(new URL("../../../tests/support/nightly-office.py", import.meta.url));

export async function officeProduct(t, respond, { extensions = async () => [], workerEnv, apiEnv } = {}) {
  const calls = [];
  let out;
  const setup = await nativeProduct(t, respond, {
    workerEnv, apiEnv,
    async configure({ directory, database }) {
      out = join(directory, "fixture-output");
      await mkdir(out);
      const log = join(directory, "generator.jsonl");
      const file = join(directory, "office-extension.mjs");
      await writeFile(file, `import { execFile } from "node:child_process";
import { appendFile, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ToolNotDispatched, toolServices } from ${JSON.stringify(new URL("../../../packages/core/dist/index.js", import.meta.url).href)};
import { persistenceServices } from ${JSON.stringify(new URL("../../../packages/persistence/dist/ports.js", import.meta.url).href)};
const exec = promisify(execFile);
export default { apiVersion: 1, id: "office-test-generator", version: "1", plugins: [{
  id: "office-generator", version: "1", contributes: [toolServices.registered],
  requires: [persistenceServices.store, persistenceServices.artifacts], activate(host) {
    const store = host.require(persistenceServices.store);
    const artifacts = host.require(persistenceServices.artifacts);
    host.contribute(toolServices.registered, {
      definitions: () => [{ name: "generate_office_file", version: "1", description: "Generate an editable report and deliver it after approval.",
        effect: "write", parameters: { type: "object", properties: { name: { type: "string" }, spec: {}, fail: { type: "boolean" } },
        required: ["name", "spec"], additionalProperties: false } }],
      async execute(_name, { name, spec, fail }, context) {
        const match = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\\.(docx|xlsx|pptx|pdf)$/.exec(name);
        if (!match) throw new ToolNotDispatched("Invalid report filename");
        await appendFile(${JSON.stringify(log)}, JSON.stringify({ name, fail: !!fail }) + "\\n");
        if (fail) throw new ToolNotDispatched("Fixture renderer rejected the draft");
        const directory = await mkdtemp(${JSON.stringify(out + "/render-")});
        try {
          const path = join(directory, name);
          let args = ["make", path, JSON.stringify(spec)];
          if (spec.sourceArtifactId) {
            const source = store.authorizedInputArtifacts(context.runId).find(({ id }) => id === spec.sourceArtifactId);
            if (!source?.name.endsWith(".pdf") || match[1] !== "pdf" || !Number.isInteger(spec.page))
              throw new ToolNotDispatched("The source PDF is unavailable to this task");
            const document = join(directory, "source.pdf");
            await writeFile(document, artifacts.read(source.id));
            args = ["extract", document, String(spec.page), path];
          }
          await exec(${JSON.stringify(python)}, [${JSON.stringify(script)}, ...args], { signal: context.signal, timeout: 9000 });
          const bytes = await readFile(path);
          return { content: "Generated " + name, artifact: { name, mediaType: "application/octet-stream", bytes } };
        } finally { await rm(directory, { recursive: true, force: true }); }
      }
    });
  }
}] };\n`);
      const profile = await writeProfile(directory, [file, ...await extensions(directory, database)]);
      calls.push(log);
      return { HYPERBOT_PROFILE: profile };
    },
  });
  const fixtures = join(setup.directory, "fixtures");
  await mkdir(fixtures);
  const started = join(setup.directory, "downloads");
  await mkdir(started);
  return { ...setup,
    bot: await setup.client.createBot("Office reviewer", "Read the sources and ask before delivering a document.",
      { enabledTools: ["generate_office_file", "save_text_artifact"] }),
    async bytes(name, spec) {
      const path = join(fixtures, name);
      await runOffice("make", path, spec);
      return { name, bytes: await readFile(path) };
    },
    async download(artifact) {
      return writeDownload(started, artifact, await setup.client.downloadArtifact(artifact.id));
    },
    async downloadFrom(client, artifact) {
      return writeDownload(started, artifact, await client.downloadArtifact(artifact.id));
    },
    async generations() { return (await readFile(calls[0], "utf8")).trim().split("\n").map(JSON.parse); },
  };
}

async function writeDownload(directory, artifact, response) {
  const folder = join(directory, artifact.id);
  await mkdir(folder, { recursive: true });
  const path = join(folder, basename(artifact.name));
  await writeFile(path, Buffer.from(await response.arrayBuffer()));
  return path;
}

export async function runOffice(command, file, definition) {
  const { stdout } = await exec(python, [script, command, file, ...(definition === undefined ? [] : [JSON.stringify(definition)])],
    { timeout: 12_000, maxBuffer: 1024 * 1024 });
  return stdout ? JSON.parse(stdout) : undefined;
}

export async function pdfPageHash(file, page) {
  const { stdout } = await exec(python, [script, "pdf-page-pixels", file, String(page)], { timeout: 12_000 });
  return JSON.parse(stdout);
}

export async function renderOffice(directory, path, format, subfolder = "rendered") {
  const profile = join(directory, basename(path) + "-office-profile");
  const target = join(directory, subfolder);
  await mkdir(target, { recursive: true });
  await exec(process.env.HYPERBOT_TEST_SOFFICE ?? "soffice", [`-env:UserInstallation=${pathToFileURL(profile).href}`, "--headless",
    "--convert-to", format, "--outdir", target, path], { timeout: 22_000 });
  return join(target, basename(path).replace(/\.[^.]+$/, "." + format));
}

export async function officeApproval(t, setup, id, prompt, inputs, names) {
  const task = await postFiles(setup.client, setup.bot, prompt, inputs);
  const open = await browserHarness(t, setup.address, setup.token);
  const { page } = await open(id, `/#bot/${setup.bot.id}/${task.conversation.id}`);
  for (const name of names) {
    assert.equal((await pendingAction(setup.client, task.run.id, t.signal)).parameters.name, name);
    await approvalCard(page).filter({ hasText: name }).getByRole("button", { name: "Allow once" }).click();
  }
  const final = await finish(setup.client, task.run.id, t.signal);
  assert.equal(final.state, "succeeded", final.error);
  return { ...task, page, artifacts: await setup.client.listArtifacts(task.run.id) };
}
