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
}

interface CatalogSkill {
  name: string;
  grants: readonly SkillGrant[];
  content: string;
  description: string;
  revision: string;
}

const maxBytes = 7168;
const validName = /^[a-z0-9][a-z0-9-]{0,63}$/;

async function readDocument(path: URL): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error("Skill must be a nonempty text file of at most 7168 bytes");
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length < 1 || length > maxBytes) throw new Error("Skill file size changed while reading");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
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
        names.add(entry.name);
      }
      const catalog: CatalogSkill[] = [];
      for (const entry of documents) {
        const markdown = await readDocument(entry.file);
        const { description, content } = await runtime.loadSkill(entry.name, markdown, AbortSignal.timeout(8_000));
        catalog.push({ name: entry.name, grants: entry.grants.map((grant) => ({ ...grant })), content, description,
          revision: createHash("sha256").update(JSON.stringify([description, content])).digest("hex") });
      }
      const scoped = (scope: ToolScope) => catalog.filter(({ grants }) => grants.some((grant) => allows(grant, scope)));
      const offer = (available: ReturnType<typeof scoped>): BoundTool => ({
        binding: createHash("sha256").update(JSON.stringify(available.map(({ name, revision }) => [name, revision]))).digest("hex"),
        definition: {
          name: "read_skill", version: "1", effect: "read",
          description: "Read a Skill's instructions before carrying out a matching task. Available Skills:\n"
            + available.map(({ name, description }) => `${name}: ${description}`).join("\n"),
          parameters: { type: "object", properties: { name: { type: "string", enum: available.map(({ name }) => name) } },
            required: ["name"], additionalProperties: false },
        },
      });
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
          return { content: selected.content };
        },
      };
      host.contribute(toolServices.scoped, provider);
    },
  };
}
