import { createBackup, restoreBackup, verifyBackup } from "@hyperbot/persistence/backup";
import { DockerDesktopArchives } from "@hyperbot/computer/archives";
import { loadServerExtensions } from "./server-extension.js";
import { loadProfile } from "./profile.js";

process.umask(0o077);

const [command, directory, ...extra] = process.argv.slice(2);
try {
  if (!directory || extra.length || !["create", "verify", "restore"].includes(command)) {
    throw new Error("Usage: pnpm backup create|verify|restore <backup-directory>");
  }
  const database = process.env.HYPERBOT_DB ?? "data/hyperbot.sqlite";
  if (database === ":memory:" && command !== "verify") throw new Error("Backup requires a database file");
  const image = process.env.HYPERBOT_DESKTOP_IMAGE;
  const extension = command === "verify" ? undefined
    : (await loadServerExtensions(process.env, (await loadProfile()).extensions)).components;
  const desktops = extension?.desktopArchives
    ?? (command !== "verify" && image ? new DockerDesktopArchives(image, process.env.HYPERBOT_DOCKER_COMMAND) : undefined);
  const summary = command === "create" ? await createBackup(database, directory, desktops, extension)
    : command === "restore" ? await restoreBackup(directory, database, desktops, extension) : await verifyBackup(directory);
  console.log(JSON.stringify({ command, ...summary }));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Backup command failed");
  process.exitCode = 1;
}
