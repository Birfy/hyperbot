import { createHash } from "node:crypto";
import { constants, closeSync, openSync, readSync, statSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { open } from "node:fs/promises";
import type { AutomationSource } from "@hyperbot/contracts";
import { agentServices, toolServices, type BoundTool, type ScopedToolProvider, type ToolScope } from "@hyperbot/core";
import { pluginCollection, type HyperbotPlugin } from "@hyperbot/runtime";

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
  userOnly?: boolean;
  denied?: readonly SkillGrant[];
  resources?: readonly { path: string; file: URL }[];
}

const validName = /^[a-z0-9][a-z0-9-]{0,63}$/;
const resourcePathPattern = "^(references|assets|scripts)/([A-Za-z0-9][A-Za-z0-9_.-]*/)*[A-Za-z0-9][A-Za-z0-9_.-]*$";
const validResourcePath = new RegExp(resourcePathPattern);
// The catalog indexes these paths, but read_skill sends only the selected resource to the Worker.
export const skillResourceLimit = 12;

async function readDocument(path: URL, maxBytes = 7168): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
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

export type SkillSource = (scope: ToolScope) => readonly SkillDocument[];
export const skillSources = pluginCollection<SkillSource>("skill-sources");

export function nativeSkillsPlugin(documents: readonly SkillDocument[] | SkillSource): HyperbotPlugin {
  return {
    id: "agent-native-skills", version: "2", contributes: [skillSources],
    activate(host) {
      host.contribute(skillSources, typeof documents === "function" ? documents : () => documents);
    },
  };
}

function stamp(file: URL, max: number) {
  const path = fileURLToPath(file);
  if (realpathSync(path) !== path) throw new Error("Indirect skill path");
  const info = statSync(path, { bigint: true });
  if (!info.isFile() || info.size < 1 || info.size > max) throw new Error("Invalid skill file");
  return [path, String(info.ino), String(info.ctimeNs), String(info.size)];
}

function metadata(entry: SkillDocument) {
  const fd = openSync(entry.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(2048);
    const preamble = buffer.toString("utf8", 0, readSync(fd, buffer)).replace(/\r\n/g, "\n");
    const end = preamble.indexOf("\n---\n");
    if (end < 0) throw new Error("Missing Skill header terminator");
    const header = preamble.slice(0, end);
    const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(header)?.[1].trim().replace(/^["']|["']$/g, "");
    const description = field("description");
    if (!header.startsWith("---\n") || !description || field("name") !== entry.name) throw new Error("Invalid Skill header");
    return { description: description.slice(0, 180), userOnly: field("disable-model-invocation") === "true" };
  } finally { closeSync(fd); }
}

export function skillCatalogPlugin(sources: readonly SkillSource[], budget = 2048): HyperbotPlugin {
  return {
    id: "skill-catalog", version: "1", requires: [agentServices.runtime], contributes: [toolServices.scoped],
    activate(host) {
      const runtime = host.require(agentServices.runtime);
      const cache = new Map<string, ReturnType<typeof metadata>>();
      function view(scope: ToolScope) {
        const seen = new Set<string>();
        const entries = [];
        const documents = sources.flatMap(source => source(scope));
        const denied = new Set(documents.filter(entry => entry.denied?.some(g => allows(g, scope))).map(entry => entry.name));
        for (const entry of documents) {
          if (!validName.test(entry.name) || seen.has(entry.name) || !entry.grants.some(g => allows(g, scope))
            || denied.has(entry.name)) continue;
          try {
            const files = entry.resources ?? [];
            if (files.length > skillResourceLimit || new Set(files.map(r => r.path.toLowerCase())).size !== files.length
              || files.some(r => !validResourcePath.test(r.path) || r.path.length > 88)) continue;
            const key = JSON.stringify([entry.name, stamp(entry.file, 7168)]);
            const meta = cache.get(key) ?? metadata(entry);
            if (cache.size >= 4096) cache.clear();
            cache.set(key, meta);
            seen.add(entry.name);
            if ((entry.userOnly || meta.userOnly) && scope.explicitSkill !== entry.name) continue;
            const revision = createHash("sha256").update(JSON.stringify([key, files.map(r => [r.path, stamp(r.file, 4096)])])).digest("hex");
            entries.push({ ...entry, ...meta, revision });
          } catch { /* A missing or malformed bundle does not hide unrelated skills. */ }
        }
        const binding = createHash("sha256").update(JSON.stringify(entries.map(e => [e.name, e.revision]))).digest("hex");
        return { entries, binding };
      }
      const provider: ScopedToolProvider = {
        definitions(scope) {
          const { entries, binding } = view(scope);
          if (!entries.length || !runtime.loadSkill) return [];
          const summaries = entries.map(e => `${e.name}: ${e.description}`).join("\n");
          const large = summaries.length > budget;
          const selected = entries.find(e => e.name === scope.explicitSkill);
          const read: BoundTool = { binding, definition: {
            name: "read_skill", version: "2", effect: "read",
            description: "Read a Skill's instructions before carrying out a matching task. "
              + (selected ? `The user explicitly selected ${selected.name}. ` : "")
              + (large ? "Use search_skills to discover names." : "Available Skills:\n" + summaries),
            parameters: { type: "object", properties: {
              name: { type: "string", ...(large ? {} : { enum: entries.map(e => e.name) }) },
              path: { type: "string", pattern: resourcePathPattern, maxLength: 88,
                description: "Omit for SKILL.md. Read an attached Skill resource by relative path." },
            }, required: ["name"], additionalProperties: false },
          } };
          if (!large) return [read];
          return [read, { binding, definition: { name: "search_skills", version: "1", effect: "read",
            description: "Find relevant authorized Skills by task or name, then call read_skill.",
            parameters: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 256 } },
              required: ["query"], additionalProperties: false } } }];
        },
        async execute(tool, args, context) {
          context.signal.throwIfAborted();
          const { entries, binding } = view(context);
          if (tool.binding !== binding) throw new Error("Skill permission or revision changed");
          if (tool.definition.name === "search_skills") {
            const query = String(args.query).toLowerCase();
            const terms = query.match(/[\p{L}\p{N}-]+/gu) ?? [];
            const hits = entries.map(({ name, description }) => ({ name, description,
              score: Number(name === query) * 100 + terms.filter(t => (name + " " + description).toLowerCase().includes(t)).length }))
              .sort((a,b) => b.score - a.score).slice(0, 1024);
            const ranked = await runtime.discoverSkills?.(query, hits.map(({ name, description }) => ({ name, description })), context.signal)
              .catch(() => { context.signal.throwIfAborted(); return []; });
            const order = new Set([...(ranked ?? []).map(name => hits.findIndex(e => e.name === name)),
              ...hits.flatMap((hit, i) => hit.score > 0 ? [i] : [])]);
            if (view(context).binding !== binding) throw new Error("Skill catalog changed");
            return { content: JSON.stringify([...order].map(i => hits[i]).filter(Boolean).slice(0, 5).map(({ name, description }) => ({ name, description }))) };
          }
          if (!runtime.loadSkill) throw new Error("Skill unavailable");
          const selected = entries.find(e => e.name === args.name);
          if (!selected) {
            return { content: JSON.stringify({
              error: "skill_unavailable",
              message: "The requested skill is not authorized for this task. Choose from available_skills or use search_skills.",
              requested_name: args.name ?? null,
              available_skills: entries.slice(0, 12).map(e => e.name),
            }) };
          }
          const resource = selected.resources?.find(r => r.path === args.path);
          if (args.path !== undefined && !resource) {
            return { content: JSON.stringify({
              error: "skill_resource_unavailable",
              message: "The requested skill resource path was not found. Use one of available_paths.",
              skill: selected.name,
              requested_path: args.path,
              available_paths: (selected.resources ?? []).map(r => r.path),
            }) };
          }
          const markdown = await readDocument(selected.file);
          const resources = resource ? [{ path: resource.path, content: await readDocument(resource.file, 4096) }] : [];
          const loaded = await runtime.loadSkill(selected.name, markdown, context.signal, resources);
          if (view(context).binding !== binding) throw new Error("Skill permission or revision changed");
          const content = resource ? loaded.resources?.find(r => r.path === resource.path)?.content : loaded.content;
          if (!content) throw new Error("Skill content unavailable");
          const paths = !resource && selected.resources?.map(r => r.path);
          return { content: paths && paths.length ? content + "\nRead an attached Skill resource with read_skill and path: " + paths.join(", ") : content };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}
