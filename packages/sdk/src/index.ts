import { isTerminal, type Bot, type Conversation, type Memory, type Run, type RunEvent } from "@hyperbot/contracts";

export class HyperbotHttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`Hyperbot API: ${status} ${code}`);
  }
}

export class HyperbotClient {
  constructor(private baseUrl: string, private token: string) {}

  async capabilities(): Promise<{ apiVersion: number; execution: string; features: string[] }> {
    return this.request("/v1/capabilities");
  }

  listBots(): Promise<Bot[]> {
    return this.request("/v1/bots");
  }

  createBot(name: string, instructions: string): Promise<Bot> {
    return this.request("/v1/bots", { name, instructions });
  }

  createConversation(botId: string): Promise<Conversation> {
    return this.request("/v1/conversations", { botId });
  }

  createRun(botId: string, input: string, key: string): Promise<Run> {
    return this.request("/v1/runs", { botId, input }, key);
  }

  sendMessage(conversationId: string, input: string, key: string): Promise<Run> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/messages`, { input }, key);
  }

  listRuns(conversationId: string): Promise<Run[]> {
    return this.request(`/v1/conversations/${encodeURIComponent(conversationId)}/runs`);
  }

  getRun(id: string): Promise<Run> {
    return this.request(`/v1/runs/${encodeURIComponent(id)}`);
  }

  listMemories(botId: string): Promise<Memory[]> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories`);
  }

  addMemory(botId: string, text: string): Promise<Memory> {
    return this.request(`/v1/bots/${encodeURIComponent(botId)}/memories`, { text });
  }

  async deleteMemory(botId: string, memoryId: string): Promise<void> {
    await this.fetch(`/v1/bots/${encodeURIComponent(botId)}/memories/${encodeURIComponent(memoryId)}`, { method: "DELETE" });
  }

  async *events(runId: string, cursor = 0, signal?: AbortSignal): AsyncGenerator<RunEvent> {
    const path = `/v1/runs/${encodeURIComponent(runId)}/events`;
    const response = await this.fetch(path, { headers: { "Last-Event-ID": String(cursor) }, signal });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += value;
        let end = buffer.indexOf("\n\n");
        while (end !== -1) {
          const data = buffer.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
          buffer = buffer.slice(end + 2);
          if (data) yield JSON.parse(data.slice(6)) as RunEvent;
          end = buffer.indexOf("\n\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async waitForRun(runId: string, onEvent?: (event: RunEvent) => void, signal?: AbortSignal): Promise<Run> {
    let cursor = 0;
    while (true) {
      signal?.throwIfAborted();
      for await (const event of this.events(runId, cursor, signal)) {
        cursor = event.id;
        onEvent?.(event);
      }
      const run = await this.request<Run>(`/v1/runs/${encodeURIComponent(runId)}`, undefined, undefined, signal);
      if (isTerminal(run.state)) {
        // A terminal commit can land just after a time-limited stream closes.
        for await (const event of this.events(runId, cursor, signal)) onEvent?.(event);
        return run;
      }
    }
  }

  private async request<T>(path: string, data?: object, key?: string, signal?: AbortSignal): Promise<T> {
    const headers = new Headers();
    if (data) headers.set("content-type", "application/json");
    if (key) headers.set("idempotency-key", key);
    const response = await this.fetch(path, {
      method: data ? "POST" : "GET", headers, body: data ? JSON.stringify(data) : undefined, signal,
    });
    return await response.json() as T;
  }

  private async fetch(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    const response = await fetch(new URL(path, this.baseUrl), { ...init, headers, redirect: "error" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new HyperbotHttpError(response.status, body.error ?? "request_failed");
    }
    return response;
  }
}
