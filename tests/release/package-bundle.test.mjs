import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, copyFile, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { verifyMinimalInstallation } from "../support/minimal-install.mjs";

const run = promisify(execFile);
const workspacePackages = fileURLToPath(new URL("../../packages/", import.meta.url));

test("the release archives form an installable TypeScript distribution outside the workspace", { timeout: 120_000 }, async (t) => {
  assert(process.env.HYPERBOT_SDK_PACKS_DIR, "Set HYPERBOT_SDK_PACKS_DIR to the packed release directory");
  const packs = await realpath(process.env.HYPERBOT_SDK_PACKS_DIR);

  const folders = (await readdir(workspacePackages, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== "local-app");
  const expected = await Promise.all(folders.map(async ({ name }) =>
    JSON.parse(await readFile(join(workspacePackages, name, "package.json"), "utf8")).name));
  const archives = (await readdir(packs)).filter((file) => file.endsWith(".tgz"));
  const manifests = await Promise.all(archives.map(async (file) => {
    const { stdout } = await run("tar", ["-xOf", join(packs, file), "package/package.json"]);
    return { file, manifest: JSON.parse(stdout) };
  }));
  assert.deepEqual(manifests.map(({ manifest }) => manifest.name).sort(), expected.sort());

  const dependencies = Object.fromEntries(manifests.map(({ file, manifest }) => [manifest.name, `file:./${file}`]));
  for (const { manifest } of manifests) {
    const published = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
    for (const [name, version] of Object.entries(published)) {
      assert(!version.startsWith("workspace:"), `${manifest.name} leaks a workspace reference to ${name}`);
      if (name.startsWith("@hyperbot/")) assert(name in dependencies, `${manifest.name} requires missing archive ${name}`);
    }
  }
  async function installConsumer(installed, options = []) {
    const root = await mkdtemp(join(tmpdir(), "hyperbot-pack-consumer-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await Promise.all(archives.map((file) => copyFile(join(packs, file), join(root, file))));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "hyperbot-package-consumer", private: true, dependencies: installed }));
    await writeFile(join(root, "pnpm-workspace.yaml"), `overrides: ${JSON.stringify(dependencies)}\n`);
    await run("pnpm", ["install", "--prefer-offline", "--ignore-scripts", ...options], { cwd: root, timeout: 40_000 });
    return root;
  }
  const consumer = await installConsumer(dependencies);
  const consumerManifest = join(consumer, "package.json");

  await run(process.execPath, ["--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "node:sqlite") throw new Error("A plugin imported the SQLite implementation");
      return next(specifier, context);
    } });
    for (const specifier of ["@hyperbot/persistence/ports", "@hyperbot/sandbox", "@hyperbot/web-search",
      "@hyperbot/pptx", "@hyperbot/composio", "@hyperbot/composio/gateway"]) {
      await import(specifier);
    }
  `], { cwd: consumer, timeout: 10_000 });

  const modules = join(await realpath(consumer), "node_modules");
  const resolve = createRequire(consumerManifest).resolve;
  for (const { manifest } of manifests) {
    const root = await realpath(join(modules, manifest.name));
    assert(root.startsWith(modules + sep), `${manifest.name} resolved outside the consumer`);
    if (manifest.types) await access(join(root, manifest.types));
    const exports = typeof manifest.exports === "string" ? ["."] : Object.keys(manifest.exports);
    for (const entry of exports.filter((entry) => !entry.includes("*"))) {
      const specifier = entry === "." ? manifest.name : manifest.name + entry.slice(1);
      const resolved = await realpath(resolve(specifier));
      assert(resolved.startsWith(root + sep), `${specifier} resolved outside its installed package`);
      if (resolved.endsWith(".js")) {
        await access(resolved.replace(/\.js$/, ".d.ts"));
        await import(pathToFileURL(resolved).href);
      }
    }
  }
  for (const path of [
    "@hyperbot/computer/runner/shell.py",
    "@hyperbot/pptx/skills/SKILL.md",
    "@hyperbot/sandbox/image/Dockerfile",
    "@hyperbot/sandbox/runner/python.py",
    "@hyperbot/web-search/upstream/dsh.mjs",
  ]) await access(join(modules, path));
  assert.throws(() => resolve("@hyperbot/local-app"), { code: "MODULE_NOT_FOUND" });
  const load = (specifier) => import(pathToFileURL(resolve(specifier)).href);
  const { persistenceServices } = await load("@hyperbot/persistence/ports");
  assert.equal((await load("@hyperbot/persistence")).persistenceServices, persistenceServices);
  assert.equal((await load("@hyperbot/persistence/sqlite-store-plugin")).storeFactoryService, persistenceServices.storeFactory);

  const platform = "@hyperbot/platform";
  const minimal = await installConsumer({ [platform]: dependencies[platform] }, ["--no-optional"]);
  await verifyMinimalInstallation(t, { directory: minimal, application: consumer });
});
