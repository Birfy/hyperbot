import { createBackup, restoreBackup, verifyBackup } from "./backup.js";
import { DockerDesktopArchives } from "./desktop-archives.js";
import { loadServerExtension } from "./server-extension.js";

process.umask(0o077);

const [command, directory, ...extra] = process.argv.slice(2);
try {
  if (!directory || extra.length || !["create", "verify", "restore"].includes(command)) {
    throw new Error("Usage: pnpm backup create|verify|restore <backup-directory>");
  }
  const database = process.env.HYPERBOT_DB ?? "data/hyperbot.sqlite";
  if (database === ":memory:" && command !== "verify") throw new Error("Backup requires a database file");
  const image = process.env.HYPERBOT_DESKTOP_IMAGE;
  const desktops = command !== "verify" && image ? new DockerDesktopArchives(image, process.env.HYPERBOT_DOCKER_COMMAND) : undefined;
  const extension = command === "verify" ? undefined : await loadServerExtension(process.env.HYPERBOT_SERVER_EXTENSION);
  const summary = command === "create" ? await createBackup(database, directory, desktops, extension)
    : command === "restore" ? await restoreBackup(directory, database, desktops, extension) : await verifyBackup(directory);
  console.log(JSON.stringify({ command, ...summary }));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Backup command failed");
  process.exitCode = 1;
}
