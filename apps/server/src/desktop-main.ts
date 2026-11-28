import { lstat, mkdir, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createDesktopHost } from "./desktop-host.js";
import { desktopSocketOwner, desktopSocketPath, desktopToken } from "./desktop-wire.js";
import { lockFile } from "./data-directory.js";
import { DockerComputerBackend } from "./docker-computer.js";
import { loadServerExtensions } from "./server-extension.js";

process.umask(0o077);

async function removeOrphan(path: string): Promise<void> {
  try {
    if (!(await lstat(path)).isSocket()) throw new Error("Desktop socket path is already occupied");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    probe.once("connect", () => {
      probe.destroy();
      reject(new Error("The desktop socket is already serving requests"));
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
      else reject(error);
    });
    probe.setTimeout(2500, () => probe.destroy(new Error("The existing desktop socket could not be checked")));
  });
  await rm(path, { force: true });
}

const socket = desktopSocketPath(process.env.HYPERBOT_DESKTOP_SOCKET ?? "");
const token = desktopToken(process.env.HYPERBOT_DESKTOP_TOKEN);
const { components: extension, computerBackendRevision } = await loadServerExtensions();
const image = process.env.HYPERBOT_DESKTOP_IMAGE;
const backend = extension?.computerBackend
  ?? (image ? new DockerComputerBackend(image, process.env.HYPERBOT_DOCKER_COMMAND || "docker") : undefined);
if (!backend) throw new Error("The desktop host requires HYPERBOT_DESKTOP_IMAGE or a computerBackend extension");
const app = createDesktopHost(backend, token, Number(process.env.HYPERBOT_DESKTOP_LIMIT || 2), computerBackendRevision);
await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
desktopSocketOwner(socket);
const unlock = lockFile(`${socket}.sqlite`, "Another Hyperbot desktop host is using this socket");
app.addHook("onClose", async () => unlock());
try {
  await removeOrphan(socket);
  await app.listen({ path: socket });
  console.log(`Hyperbot desktop host listening at ${socket}`);
} catch (error) {
  await app.close();
  throw error;
}

const stop = () => { void app.close().catch(() => { process.exitCode = 1; }); };
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
