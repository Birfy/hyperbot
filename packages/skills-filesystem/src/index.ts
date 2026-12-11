import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeSkillsPlugin, skillResourceLimit, type SkillDocument, type SkillGrant } from "@hyperbot/skills";

export interface SkillRoot {
  directory: string;
  grants: readonly SkillGrant[];
  denied?: readonly SkillGrant[];
}

export function filesystemSkillsPlugin(roots: readonly SkillRoot[]) {
  const plugin = nativeSkillsPlugin(scope => {
    const documents: SkillDocument[] = [];
    for (const root of roots) {
      try {
        if (!root.grants.some(g => g.botId === scope.botId && g.userId === scope.userId
          && (g.applicationId ?? null) === scope.appId && (g.groupId ?? null) === scope.groupId
          && (g.automationSource ?? null) === (scope.triggerSource ?? null))) continue;
        const base = realpathSync(root.directory);
        for (const item of readdirSync(base, { withFileTypes: true })) {
          if (!item.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.name)) continue;
          const directory = join(base, item.name);
          const resources: { path: string; file: URL }[] = [];
          function scan(prefix: string) {
            for (const file of readdirSync(join(directory, prefix), { withFileTypes: true })) {
              if (resources.length === skillResourceLimit) return;
              const path = prefix + file.name;
              if (path.length > 88) continue;
              if (file.isDirectory() && (prefix || ["references", "scripts", "assets"].includes(path))) scan(path + "/");
              if (prefix && file.isFile()) resources.push({ path, file: pathToFileURL(join(directory, path)) });
            }
          }
          try { scan(""); } catch { continue; }
          documents.push({ name: item.name, file: pathToFileURL(join(directory, "SKILL.md")),
            resources, grants: root.grants, denied: root.denied });
        }
      } catch { /* An offline directory is unavailable until the next refresh. */ }
    }
    return documents;
  });
  return { ...plugin, id: "filesystem-skills" };
}
