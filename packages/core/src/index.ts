import type { Artifact, ComputerInput, ExecutionRequest, ExecutionResult, Memory, ToolDefinition, Turn, WorkerToolReply } from "@hyperbot/contracts";

export interface ExecutionTarget {
  executionId: string;
  workerId?: string;
  onOutput?(text: string): void;
}

export interface AgentRuntime {
  workerId?(): Promise<string | null>;
  execute(request: ExecutionRequest, target?: ExecutionTarget): Promise<ExecutionResult>;
  validateContinuation?(runId: string, continuation: string, workerId?: string): Promise<void>;
  resume?(runId: string, continuation: string, replies: WorkerToolReply[], target?: ExecutionTarget): Promise<ExecutionResult>;
  discard?(runId: string, continuation: string, workerId?: string): Promise<void>;
  cancel?(runId: string, workerId?: string): Promise<void>;
}

export interface ToolScope {
  runId: string;
  botId: string;
  userId: string;
  appId: string | null;
  groupId: string | null;
}

export interface ToolContext extends ToolScope {
  callId: string;
  signal: AbortSignal;
}

export interface ToolResult {
  content: string;
  artifact?: Pick<Artifact, "name" | "mediaType"> & { text: string };
  image?: Uint8Array;
}

export interface ToolProvider {
  definitions(): readonly ToolDefinition[];
  available?(name: string, scope: ToolScope): boolean;
  execute(name: string, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface BoundTool { definition: ToolDefinition; binding: string }

export interface ScopedToolProvider {
  definitions(scope: ToolScope): readonly BoundTool[];
  execute(tool: BoundTool, parameters: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface ArtifactStore {
  put(id: string, bytes: Uint8Array): void;
  read(id: string): Uint8Array;
}

export interface ComputerBackend {
  readonly width: number;
  readonly height: number;
  running(): Promise<string[]>;
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  snapshot(id: string, signal?: AbortSignal): Promise<Uint8Array>;
  input(id: string, action: ComputerInput, signal?: AbortSignal): Promise<void>;
  clearClipboard(id: string): Promise<void>;
}

export interface ContextCompressor {
  compact(history: readonly Turn[]): Turn[];
}

export interface MemoryStore {
  listMemories(botId: string, limit?: number): Memory[];
  addMemory(botId: string, text: string): Memory;
  deleteMemory(botId: string, memoryId: string): boolean;
}

export interface MemoryRetriever {
  retrieve(input: string, candidates: readonly Memory[]): string[];
}

export class RecentTurns implements ContextCompressor {
  compact(history: readonly Turn[]): Turn[] {
    const selected: Turn[] = [];
    let remaining = 12_000;
    for (const turn of history.slice(-8).reverse()) {
      const size = turn.input.length + turn.output.length;
      if (size > remaining) break;
      selected.push(turn);
      remaining -= size;
    }
    return selected.reverse();
  }
}

export class KeywordMemories implements MemoryRetriever {
  retrieve(input: string, candidates: readonly Memory[]): string[] {
    const normalizedInput = input.toLocaleLowerCase();
    const terms = Array.from(new Set(normalizedInput.match(/[\p{L}\p{N}]{2,}/gu) ?? []));
    return candidates
      .filter(({ text }) => {
        const normalizedMemory = text.toLocaleLowerCase();
        // Match words when delimited, and substrings for unsegmented text.
        return terms.some((term) => normalizedMemory.includes(term))
          || (normalizedMemory.length >= 2 && normalizedInput.includes(normalizedMemory));
      })
      .slice(0, 5)
      .map(({ text }) => text);
  }
}
