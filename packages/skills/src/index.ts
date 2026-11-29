import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { AutomationSource } from "@hyperbot/contracts";
import { agentServices, toolServices, type BoundTool, type ScopedToolProvider, type ToolScope } from "@hyperbot/core";
import type { HyperbotPlugin } from "@hyperbot/runtime";

export interface SkillGrant {
  botId: string;
  userId: string;
  applicationId?: string;
  groupId?: string;
  automationSource?: AutomationSource;
}

export interface SkillDocument {
  name: string;
  file: URL;
  grants: readonly SkillGrant[];
  resources?: readonly { path: string; file: URL }[];
}

interface CatalogSkill {
  name: string;
  grants: readonly SkillGrant[];
  content: string;
  description: string;
  revision: string;
  resources: ReadonlyMap<string, string>;
}

const validName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const resourcePathPattern = "^(references|assets|scripts)/([A-Za-z0-9][A-Za-z0-9_.-]*/)*[A-Za-z0-9][A-Za-z0-9_.-]*$";
const validResourcePath = new RegExp(resourcePathPattern);

async function readDocument(path: URL, maxBytes = 7168): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error(`Skill must be a nonempty text file of at most ${maxBytes} bytes`);
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length < 1 || length > maxBytes) throw new Error("Skill file size changed while reading");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    if (!text || text.includes("\0")) throw new Error("Skill must contain UTF-8 text");
    return text;
  } finally {
    await file.close();
  }
}

function allows(grant: SkillGrant, scope: ToolScope): boolean {
  return grant.botId === scope.botId && grant.userId === scope.userId
    && (grant.applicationId ?? null) === scope.appId
    && (grant.groupId ?? null) === scope.groupId
    && (grant.automationSource ?? null) === (scope.triggerSource ?? null);
}

export function nativeSkillsPlugin(documents: readonly SkillDocument[]): HyperbotPlugin {
  return {
    id: "agent-native-skills",
    version: "1",
    requires: [agentServices.runtime],
    contributes: [toolServices.scoped],
    async activate(host) {
      const runtime = host.require(agentServices.runtime);
      if (!runtime.loadSkill) throw new Error("The selected Agent Core runtime does not support native Skills");
      const names = new Set<string>();
      if (!documents.length || documents.length > 16) throw new Error("Configure between 1 and 16 native Skills");
      for (const entry of documents) {
        if (!validName.test(entry.name) || names.has(entry.name) || !entry.grants.length
          || entry.grants.some((grant) => !grant.botId || !grant.userId)) {
          throw new Error("Native Skills require unique names and explicit Bot and user grants");
        }
        const paths = entry.resources?.map(({ path }) => path) ?? [];
        if (paths.length > 8 || paths.some((path) => typeof path !== "string" || path.length > 88 || !validResourcePath.test(path))) {
          throw new Error("Skill resources require up to eight distinct paths under references/, assets/, or scripts/");
        }
        const namesWithinSkill = paths.map((path) => path.toLowerCase());
        if (new Set(namesWithinSkill).size !== paths.length
          || namesWithinSkill.some((path) => namesWithinSkill.some((other) => other.startsWith(path + "/")))) {
          throw new Error("Skill resource paths overlap");
        }
        names.add(entry.name);
      }
      const catalog: CatalogSkill[] = [];
      for (const entry of documents) {
        const markdown = await readDocument(entry.file);
        const resources = await Promise.all([...(entry.resources ?? [])].sort((a, b) => a.path.localeCompare(b.path))
          .map(async ({ path, file }) => ({ path, content: await readDocument(file, 4096) })));
        const result = await runtime.loadSkill(entry.name, markdown, AbortSignal.timeout(8_000), resources);
        const { description, content } = result;
        const loaded = result.resources ?? [];
        if (loaded.length !== resources.length || resources.some(({ path }, index) => path !== loaded[index].path)) {
          throw new Error("Agent Core did not load the configured Skill resources");
        }
        catalog.push({ name: entry.name, grants: entry.grants.map((grant) => ({ ...grant })), content, description,
          resources: new Map(loaded.map(({ path, content }) => [path, content])),
          revision: createHash("sha256").update(JSON.stringify([description, content, ...(loaded.length ? [loaded] : [])])).digest("hex") });
      }
      const scoped = (scope: ToolScope) => catalog.filter(({ grants }) => grants.some((grant) => allows(grant, scope)));
      const offer = (available: ReturnType<typeof scoped>): BoundTool => {
        const hasResources = available.some(({ resources }) => resources.size > 0);
        return {
          binding: createHash("sha256").update(JSON.stringify(available.map(({ name, revision }) => [name, revision]))).digest("hex"),
          definition: {
            name: "read_skill", version: "1", effect: "read",
            description: "Read a Skill's instructions before carrying out a matching task. Available Skills:\n"
              + available.map(({ name, description }) => `${name}: ${description}`).join("\n"),
            parameters: { type: "object", properties: {
              name: { type: "string", enum: available.map(({ name }) => name) },
              ...(hasResources && { path: { type: "string", pattern: resourcePathPattern, maxLength: 88,
                description: "Omit for SKILL.md. Use an attached resource path listed in that Skill's instructions." } }),
            }, required: ["name"], additionalProperties: false },
          },
        };
      };
      const provider: ScopedToolProvider = {
        definitions(scope) {
          const available = scoped(scope);
          return available.length ? [offer(available)] : [];
        },
        async execute(tool, parameters, context) {
          context.signal.throwIfAborted();
          const available = scoped(context);
          const selected = available.find(({ name }) => name === parameters.name);
          if (!selected || tool.binding !== offer(available).binding) throw new Error("Skill permission or revision changed");
          const content = parameters.path === undefined ? selected.content : selected.resources.get(String(parameters.path));
          return { content: content ?? "This resource path is unavailable for the selected Skill. Read the Skill to see its attached resources." };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}
