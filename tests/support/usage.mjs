import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeProfile } from "./profiles.mjs";

export async function usageProfile(directory, caps) {
  const extension = join(directory, "caps.mjs");
  const module = new URL("../../packages/usage/dist/index.js", import.meta.url);
  await writeFile(extension, `import { modelCapsPlugin } from ${JSON.stringify(module.href)};
export default { apiVersion: 1, id: "usage-fixture", version: "1", plugins: [modelCapsPlugin(${JSON.stringify(caps)})] };`);
  return writeProfile(directory, [extension]);
}
