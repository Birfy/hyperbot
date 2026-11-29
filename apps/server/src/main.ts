import { httpPlugin, httpServices, type createApi } from "@hyperbot/http";
import { activateHyperbotProfile, migrateHyperbotProfile } from "@hyperbot/platform";

process.umask(0o077);

function secret(name: string): string {
  const value = process.env[name];
  if (!value || !/^[\x21-\x7e]{24,}$/.test(value)) throw new Error(`${name} requires at least 24 printable characters`);
  return value;
}

const apiToken = secret("HYPERBOT_API_TOKEN");
const workerToken = secret("HYPERBOT_WORKER_TOKEN");
if (apiToken === workerToken) throw new Error("Public API and worker credentials must differ");
const options = {
  database: process.env.HYPERBOT_DB ?? "data/hyperbot.sqlite",
  profile: process.env.HYPERBOT_PROFILE || "application",
  env: process.env,
};
if (process.argv.includes("--migrate-only")) {
  await migrateHyperbotProfile(options);
  process.exit(0);
}
const watchParent = process.env.HYPERBOT_STOP_WITH_PARENT === "1";
const profile = await activateHyperbotProfile({
  ...options,
  worker: { url: process.env.HYPERBOT_WORKER_URL ?? "http://127.0.0.1:8702", token: workerToken },
  reservedCredentials: [apiToken],
  adapterPlugins: [httpPlugin],
  maxActiveRuns: Number(process.env.HYPERBOT_MAX_ACTIVE_RUNS ?? 2),
  shutdownDrainMs: watchParent ? 25_000 : undefined,
});
let app: ReturnType<typeof createApi>;
try {
  const { computers } = profile.execution;
  if (computers && !computers.available) console.warn("Desktop backend was unavailable during startup");
  app = profile.host.require(httpServices.api)({
    ...profile.execution,
    token: apiToken,
    closeStoreOnClose: false,
    modelCatalog: profile.modelCatalog,
    identity: profile.identity,
    webhookIngress: profile.webhooks,
    logger: { level: process.env.HYPERBOT_LOG_LEVEL || "info" },
  });
} catch (error) {
  await profile.host.close();
  throw error;
}
app.addHook("onClose", () => profile.host.close());

let closing = false;
const stop = () => {
  if (closing) return;
  closing = true;
  if (watchParent) process.stdin.pause();
  void app.close().catch(() => { process.exitCode = 1; });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const address = await app.listen({ host: "127.0.0.1", port: Number(process.env.HYPERBOT_PORT ?? 8701) });
  if (watchParent) process.stdin.once("end", stop).resume();
  for (const [id, version] of profile.modules) console.log(`Hyperbot server extension ${id} ${version}`);
  console.log(`Hyperbot API listening at ${address}`);
} catch (error) {
  await app.close();
  throw error;
}
