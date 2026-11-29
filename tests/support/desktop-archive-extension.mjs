import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const root = process.env.HYPERBOT_TEST_PROFILE_DIRECTORY;
const adapterId = process.env.HYPERBOT_TEST_PROFILE_ADAPTER ?? "source-profile-store";
const format = "fixture-desktop-json-v1";
const running = new Set();
const profile = (id) => adapterId === "target-profile-store" ? join(root, "computers", id, "profile.json") : join(root, `${id}.json`);
const owner = (id) => join(root, `${id}.restore`);

async function checkOwner(id, operation) {
  if (existsSync(owner(id))) {
    if (await readFile(owner(id), "utf8") !== operation) throw new Error("Profile belongs to another restore");
  } else if (existsSync(profile(id))) {
    throw new Error("Profile already exists");
  }
}

const backend = {
  width: 1024, height: 768,
  async running() { return [...running]; },
  async start(id) {
    await readFile(profile(id));
    running.add(id);
  },
  async stop(id) { running.delete(id); },
  async snapshot(id) {
    if (!running.has(id)) throw new Error("Computer is asleep");
    const data = JSON.parse(await readFile(profile(id), "utf8"));
    return Buffer.from(data.frame, "base64");
  },
  async clearClipboard() {},
  async input() {},
};
const archiveProvider = {
  id: adapterId,
  version: process.env.HYPERBOT_TEST_PROFILE_VERSION ?? "1",
  format,
  restoreFormats: [format],
  async captureIds(ids) { return ids.filter((id) => existsSync(profile(id))); },
  async capture(id, target) { await copyFile(profile(id), target, constants.COPYFILE_EXCL); },
  async checkRestore(ids, operation, incoming) {
    if (incoming !== format) throw new Error("Profile format mismatch");
    for (const id of ids) await checkOwner(id, operation);
  },
  async restore(id, source, operation, incoming) {
    if (incoming !== format) throw new Error("Profile format mismatch");
    if (id === process.env.HYPERBOT_TEST_PROFILE_FAIL) throw new Error("Interrupted fixture profile restore");
    await mkdir(dirname(profile(id)), { recursive: true, mode: 0o700 });
    await checkOwner(id, operation);
    if (!existsSync(owner(id))) await writeFile(owner(id), operation, { flag: "wx", mode: 0o600 });
    const pending = `${profile(id)}.${operation}`;
    await copyFile(source, pending);
    await rename(pending, profile(id));
  },
};
const computer = { id: "computer-backend" };
const plugins = [{
  id: "bot-computer", version: "1", provides: [computer],
  activate(host) { host.provide(computer, { backend }); },
}];
const archives = { id: "desktop-archives" };
plugins.push({
  id: "fixture-desktop-archives", version: "1", provides: [archives],
  activate(host) { host.provide(archives, archiveProvider); },
});
export default { apiVersion: 1, id: "archive-fixture", version: "1", plugins };
