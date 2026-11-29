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
  const command = /^(记住|忘掉)(?:\s*[：:]\s*|\s+|(?=我|以后|下次|每次))([\s\S]+)$/u.exec(input);
  if (!command) return undefined;
  if (!memory) return "当前部署已关闭 Bot 记忆。";
  if (!canWrite) return "这条会话只能使用 Bot 已共享的记忆。";
  const text = command[2].trim();
  if (text.length > 1_000) return "请将记忆指令缩短到 1000 字以内。";
  const source: MemorySource = { kind: "conversation", userId: scope.userId, runId: scope.runId, actionId: null };
  if (command[1] === "记住") {
    beforeWrite();
    memory.addMemory(scope.botId, text, {}, source);
    return "已存为我的私有记忆。";
  }
  const matches = memory.findMemories(scope.botId, text);
  if (matches.length > 1) return "有多条记忆完全匹配。请在 Bot 设置中选择要删除的那条。";
  const [match] = matches;
  if (!match) return "未找到这条记忆。请使用完整内容或记忆 ID。";
  beforeWrite();
  const removed = memory.deleteMemoryIfVersion
    ? memory.deleteMemoryIfVersion(scope.botId, match.id, match.version, source) : memory.deleteMemory(scope.botId, match.id, source);
  if (removed === "conflict") return "这条记忆已更新。请核对最新内容后再删除。";
  return removed ? "已删除这条记忆。" : "未找到这条记忆。请使用完整内容或记忆 ID。";
}
