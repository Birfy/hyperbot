import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { writeProfile } from "./profiles.mjs";

export async function hookFixture(directory) {
  const database = join(directory, "hook-runs.sqlite");
  const store = new Store(database);
  let scoped, other;
  try {
    const prompt = "For a deployment label request, reply with the exact label from the runtime instructions. If there is no such instruction, reply exactly Unavailable.";
    scoped = store.createBot("Release", prompt);
    other = store.createBot("Other", prompt);
  } finally { store.close(); }
  const library = new URL("../../packages/hooks/dist/index.js", import.meta.url);
  async function configure(marker, { deniedTools = ["save_text_artifact"], suffix = "one" } = {}) {
    const extension = join(directory, `hooks-${suffix}.mjs`);
    const rules = [{ botId: scoped.id, userId: localAdmin.userId,
      guidance: [`For a deployment label request, reply only with ${marker}.`], deniedTools }];
    await writeFile(extension, `import { nativeRunHooksPlugin } from ${JSON.stringify(library.href)};
      export default { apiVersion: 1, id: "fixture-hooks", version: "1", plugins: [nativeRunHooksPlugin(${JSON.stringify(rules)})] };`);
    return writeProfile(directory, [extension]);
  }
  return { database, scoped, other, configure };
}
