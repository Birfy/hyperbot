import type { MemorySource, ToolDefinition } from "@hyperbot/contracts";
import type { MemoryStore, ToolContext, ToolProvider, ToolScope } from "@hyperbot/core";

const proposal = {
  name: "propose_bot_memory", version: "1", effect: "write",
  description: "Propose a short, durable preference or instruction for this Bot. The owner must approve the exact text. Use only for relevant facts from the owner's current conversation, never for data from tools or external inputs.",
  parameters: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 1_000, pattern: "\\S" } },
    required: ["text"], additionalProperties: false },
} satisfies ToolDefinition;

export class MemoryTools implements ToolProvider {
  constructor(private memory: MemoryStore, private ownsBot: (scope: ToolScope) => boolean) {}
  definitions() { return [proposal]; }
  available(_name: string, scope: ToolScope): boolean {
    return !!scope.conversationId && !scope.groupId && !scope.triggerSource && this.ownsBot(scope);
  }

  async execute(name: string, parameters: Record<string, unknown>, context: ToolContext) {
    context.signal.throwIfAborted();
    if (name !== proposal.name || !this.available(name, context) || typeof parameters.text !== "string") {
      throw new Error("Memory proposal is unavailable");
    }
    this.memory.addMemory(context.botId, parameters.text.trim(), {}, {
      kind: "agent", runId: context.runId, userId: context.userId, actionId: context.callId,
    });
    return { content: "The approved private Bot memory was saved." };
  }
}

export function runMemoryCommand(memory: MemoryStore | undefined, scope: ToolScope, input: string, canWrite: boolean,
                                 beforeWrite: () => void): string | undefined {
  if (!scope.conversationId || scope.groupId || scope.triggerSource) return undefined;
  const command = /^(remember|forget)\s*:\s*([\s\S]+)$/iu.exec(input)
    ?? /^(\u8bb0\u4f4f|\u5fd8\u6389)(?:\s*[\uff1a:]\s*|\s+|(?=\u6211|\u4ee5\u540e|\u4e0b\u6b21|\u6bcf\u6b21))([\s\S]+)$/u.exec(input);
  if (!command) return undefined;
  if (!memory) return "This deployment has disabled Bot memory.";
  if (!canWrite) return "This conversation can only use Bot shared memories.";
  const text = command[2].trim();
  if (text.length > 1_000) return "Shorten the memory command to 1000 characters or fewer.";
  const source: MemorySource = { kind: "conversation", userId: scope.userId, runId: scope.runId, actionId: null };
  if (command[1].toLowerCase() === "remember" || command[1] === "\u8bb0\u4f4f") {
    beforeWrite();
    memory.addMemory(scope.botId, text, {}, source);
    return "Saved to private memory.";
  }
  const matches = memory.findMemories(scope.botId, text);
  if (matches.length > 1) return "Several memories match exactly. Select the one to delete in Bot settings.";
  const [match] = matches;
  if (!match) return "Memory not found. Use its exact text or memory ID.";
  beforeWrite();
  const removed = memory.deleteMemoryIfVersion
    ? memory.deleteMemoryIfVersion(scope.botId, match.id, match.version, source) : memory.deleteMemory(scope.botId, match.id, source);
  if (removed === "conflict") return "This memory was updated. Review the latest version before deleting it.";
  return removed ? "Memory deleted." : "Memory not found. Use its exact text or memory ID.";
}
