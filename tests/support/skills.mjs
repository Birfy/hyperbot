import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localAdmin } from "../../packages/persistence/dist/access.js";
import { Store } from "../../packages/persistence/dist/store.js";
import { writeProfile } from "./profiles.mjs";

export async function skillFixture(directory, marker) {
  const database = join(directory, "skills.sqlite");
  const store = new Store(database);
  let allowed, other;
  try {
    const prompt = "For a status report request, call read_skill with status-report if offered. Follow the formatting instructions returned by the Skill. If it is unavailable, reply exactly Unavailable.";
    allowed = store.createBot("Reports", prompt);
    other = store.createBot("Other", prompt);
  } finally { store.close(); }

  const document = join(directory, "SKILL.md");
  await writeFile(document, `---
name: status-report
description: Provide the single required output for a status report.
---
Call read_skill again with name status-report and path references/format.txt. Output exactly the reference code given in that file.
`);
  await writeFile(join(directory, "format.txt"), `Output only this reference code as plain text: ${marker}\n`);
  const module = join(directory, "skills.mjs");
  const library = new URL("../../packages/skills/dist/index.js", import.meta.url);
  await writeFile(module, `import { nativeSkillsPlugin } from ${JSON.stringify(library.href)};
export default { apiVersion: 1, id: "fixture-skills", version: "1", plugins: [
  nativeSkillsPlugin([{ name: "status-report", file: new URL("./SKILL.md", import.meta.url),
    resources: [{ path: "references/format.txt", file: new URL("./format.txt", import.meta.url) }],
    grants: [{ botId: ${JSON.stringify(allowed.id)}, userId: ${JSON.stringify(localAdmin.userId)} }] }]),
] };`);
  const profile = await writeProfile(directory, [module]);
  return { allowed, other, database, profile };
}
