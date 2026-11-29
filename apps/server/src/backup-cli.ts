import { createBackup, restoreBackup, verifyBackup } from "@hyperbot/persistence/backup";
import { storageSelection } from "@hyperbot/persistence";
import { platformServices, storageServices } from "@hyperbot/core";
import { activatePlugins } from "@hyperbot/runtime";
import { loadProfile, loadServerExtensions } from "@hyperbot/platform";

process.umask(0o077);

const [command, directory, ...extra] = process.argv.slice(2);
try {
  if (!directory || extra.length || !["create", "verify", "restore"].includes(command)) {
    throw new Error("Usage: pnpm backup create|verify|restore <backup-directory>");
  }
  const database = process.env.HYPERBOT_DB ?? "data/hyperbot.sqlite";
  if (database === ":memory:" && command !== "verify") throw new Error("Backup requires a database file");
  const image = process.env.HYPERBOT_DESKTOP_IMAGE;
  if (command === "verify") {
    console.log(JSON.stringify({ command, ...await verifyBackup(directory) }));
  } else {
    const { plugins } = await loadServerExtensions((await loadProfile()).extensions);
    const installed = [...plugins.values()];
    const provided = new Set(installed.flatMap((plugin) => plugin.provides?.map(({ id }) => id) ?? []));
    const services = [platformServices.desktopArchives, ...Object.values(storageServices)]
      .filter(({ id }) => provided.has(id));
    const host = await activatePlugins(installed, services, "required");
    try {
      let desktops = host.get(platformServices.desktopArchives);
      if (!desktops && image) {
        const { DockerDesktopArchives } = await import("@hyperbot/computer/archives");
        desktops = new DockerDesktopArchives(image, process.env.HYPERBOT_DOCKER_COMMAND);
      }
      const storage = storageSelection(host);
      const summary = command === "create" ? await createBackup(database, directory, desktops, storage)
        : await restoreBackup(directory, database, desktops, storage);
      console.log(JSON.stringify({ command, ...summary }));
    } finally {
      await host.close();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Backup command failed");
  process.exitCode = 1;
}
