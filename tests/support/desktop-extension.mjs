const running = new Set();
const screen = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKz0AAAAASUVORK5CYII=", "base64");

const backend = {
  width: 1024, height: 768,
  async running() { return [...running]; },
  async start(id) { running.add(id); },
  async stop(id) { running.delete(id); },
  async snapshot() { return screen; },
  async input() {},
  async clearClipboard() {},
  async exportFile() { return Buffer.alloc(0); },
  async stageArtifact(_id, runId, artifact) { return `/tmp/hyperbot-inputs/${runId}/${artifact.id}/${artifact.name}`; },
};
const computer = { id: "computer-backend" };
const plugins = [{
  id: "bot-computer", version: "1", provides: [computer],
  activate(host) { host.provide(computer, { backend }); },
}];
export default { apiVersion: 1, id: "desktop-protocol-fixture", version: "1", plugins };
