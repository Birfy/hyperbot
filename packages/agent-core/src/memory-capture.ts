import type { BotModel } from "@hyperbot/contracts";
import type { AgentCoreRuntime, MemoryCapture } from "@hyperbot/core";

/** Uses an isolated, tool-free Agent Core invocation for classification. */
export class AgentCoreMemoryCapture implements MemoryCapture {
  readonly id = "agent-core-memory-capture";
  readonly version = "1";

  constructor(private runtime: Pick<AgentCoreRuntime, "extractMemory">) {}

  async extract(message: string, signal?: AbortSignal, model?: BotModel): Promise<string[]> {
    const statements = message.split("\n");
    return (await this.runtime.extractMemory(statements, signal, model)).map((index) => statements[index]);
  }
}
