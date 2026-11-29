import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../../packages/persistence/dist/store.js";
import { localOwnerId } from "../../packages/persistence/dist/access.js";
import { writeProfile } from "./profiles.mjs";

export async function steeringFixture(directory, { enabledTools = [] } = {}) {
  const database = join(directory, "steering.sqlite");
  const store = new Store(database);
  let allowed, excluded;
  try {
    allowed = store.createBot("Draft Bot", "Follow the latest authorized user instruction.", localOwnerId, null, enabledTools);
    excluded = store.createBot("Other Bot", "Answer the user.");
  } finally {
    store.close();
  }
  const extension = join(directory, "steering.mjs");
  const plugin = JSON.stringify(new URL("../../packages/steering/dist/index.js", import.meta.url).href);
  await writeFile(extension, `import { nativeSteeringPlugin } from ${plugin};
export default { apiVersion: 1, id: "steering-fixture", version: "1", plugins: [
  nativeSteeringPlugin(${JSON.stringify([{ botId: allowed.id, userId: localOwnerId }])}),
] };`);
  return { allowed, excluded, database, profile: await writeProfile(directory, [extension]) };
}
