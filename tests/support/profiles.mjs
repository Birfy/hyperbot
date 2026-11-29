import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeProfile(directory, extensions = [], disableFeatures = [], base = "application") {
  if (!extensions.length && !disableFeatures.length) return base;
  const path = join(directory, `profile-${randomUUID()}.json`);
  await writeFile(path, JSON.stringify({ base, extensions, disableFeatures }));
  return path;
}
