import { activatePlugins } from "@hyperbot/runtime";
import { lstat, mkdir, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { platformServices } from "@hyperbot/core";
import { createDesktopHost } from "@hyperbot/computer/host";
import { desktopSocketOwner, desktopSocketPath, desktopToken } from "@hyperbot/computer-protocol";
import { lockFile } from "@hyperbot/persistence/data-directory";
import { computerBackendPlugin, loadProfile, loadServerExtensions } from "@hyperbot/platform";
import { computerBackendRevision } from "@hyperbot/execution/computers";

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
const { features, extensions } = await loadProfile();
if (!features.enabled("desktop-cua")) throw new Error("Desktop CUA is disabled by the Hyperbot profile");
const { plugins } = await loadServerExtensions(extensions);
const builtin = computerBackendPlugin(process.env);
const replacements = [...plugins.values()].some(({ provides }) => provides?.some(({ id }) => id === platformServices.computerBackend.id));
const composition = new Map(replacements ? plugins : [[builtin.id, builtin], ...plugins]);
const host = await activatePlugins([...composition.values()], [platformServices.computerBackend], "required");
let app: ReturnType<typeof createDesktopHost> | undefined;
try {
  const binding = host.require(platformServices.computerBackend);
  if (!binding) throw new Error("The desktop host requires HYPERBOT_DESKTOP_IMAGE or a computer backend plugin");
  app = createDesktopHost(binding.backend, token, Number(process.env.HYPERBOT_DESKTOP_LIMIT || 2), computerBackendRevision(host, new Set(plugins.keys())));
  app.addHook("onClose", () => host.close());
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
  desktopSocketOwner(socket);
  const unlock = lockFile(`${socket}.sqlite`, "Another Hyperbot desktop host is using this socket");
  app.addHook("onClose", async () => unlock());
  await removeOrphan(socket);
  await app.listen({ path: socket });
  console.log(`Hyperbot desktop host listening at ${socket}`);
} catch (error) {
  try { await app?.close(); } finally { await host.close(); }
  throw error;
}

const stop = () => { void app?.close().catch(() => { process.exitCode = 1; }); };
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
