import type { BotModel } from "@hyperbot/contracts";
import type { AgentCoreRuntime, MemoryCapture, ModelBudgetGrant } from "@hyperbot/core";

/** Uses an isolated, tool-free Agent Core invocation for classification. */
export class AgentCoreMemoryCapture implements MemoryCapture {
  readonly id = "agent-core-memory-capture";
  readonly version = "1";

  constructor(private runtime: Pick<AgentCoreRuntime, "extractMemory" | "reviewMemory">) {
    this.review = runtime.reviewMemory?.bind(runtime);
  }

  readonly review?: MemoryCapture["review"];

  async extract(message: string, signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant): Promise<string[]> {
    const statements = message.split("\n");
    return (await this.runtime.extractMemory(statements, signal, model, usageHost)).map((index) => statements[index]);
  }
}
