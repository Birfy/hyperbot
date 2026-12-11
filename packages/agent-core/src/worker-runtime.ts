import { randomUUID } from "node:crypto";
import type { BotModel, BotModelCatalog, ExecutionRequest, ExecutionResult, WorkerToolReply } from "@hyperbot/contracts";
import type { AgentCoreRuntime, ExecutionTarget, ModelBudgetGrant, McpConnection, McpCatalogTool, McpCatalogResource, McpCallReply, SkillResource, SummarizeContext } from "@hyperbot/core";
import { ContinuationUnavailable, maxDownloadedArtifactBytes, WorkerInterrupted, WorkerUnavailable } from "@hyperbot/core";
import { isWorkerMessage, type WorkerMessages } from "./worker-protocol.js";

const WORKER_STREAM = "application/x-ndjson";
const REQUEST_SCHEMA = {
  execute: "ExecutionRequest",
  "compact-context": "CompactContextRequest",
  "extract-memory": "MemoryExtractionRequest",
  "review-memory": "MemoryReviewRequest",
  "recall-memory": "MemoryRecallRequest",
  "discover-skills": "SkillDiscoveryRequest",
  "load-skill": "SkillLoadRequest",
  "read-attachment": "AttachmentReadRequest",
  "read-webpage": "WebpageReadRequest",
  "download-public-file": "WebpageReadRequest",
  "mcp-discover": "McpDiscoverRequest",
  "mcp-call": "McpCallRequest",
  "mcp-discover-resources": "McpResourceDiscoverRequest",
  "mcp-read-resource": "McpResourceReadRequest",
  resume: "ResumeRequest",
  continuation: "Continuation",
  cancel: "RunRequest",
  "cancel-execution": "RunRequest",
  "execution-receipt": "RunRequest",
} as const;

type WorkerRoute = keyof typeof REQUEST_SCHEMA;

export { ContinuationUnavailable, WorkerInterrupted, WorkerUnavailable } from "@hyperbot/core";

function controlBudgetMs(): number {
  const raw = process.env.HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS ?? "0";
  const seconds = Number(raw);
  if (!/^\d+$/.test(raw) || seconds > 3600) throw new Error("Invalid worker control timeout");
  return seconds * 1000;
}

export class WorkerRuntime implements AgentCoreRuntime {
  readonly usesPersistentAgent = true;
  private workerModel?: { workerId: string; protocol: number; agentCore?: string; toolCatalog?: 1; acceptsImages?: boolean; model?: BotModel };

  constructor(private baseUrl: URL, private token: string, private streamIdleMs = Math.max(95_000, controlBudgetMs() + 2_000)) {}

  async workerId(): Promise<string | null> {
    try {
      const response = await fetch(new URL("/internal/v1/health", this.baseUrl), {
        headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(1_200), redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const state: unknown = await response.json();
      if (!isWorkerMessage("HealthReply", state)) return null;
      const images = response.headers.get("x-hyperbot-model-accepts-images");
      const version = response.headers.get("x-hyperbot-agent-core-version");
      const toolCatalog = response.headers.get("x-hyperbot-tool-catalog");
      const acceptsImages = images === "0" || images === "1" ? images === "1" : undefined;
      const candidate = { id: response.headers.get("x-hyperbot-model-id"), acceptsImages };
      this.workerModel = { workerId: state.workerId, protocol: state.protocol, acceptsImages,
        agentCore: version && /^[a-zA-Z0-9._+-]{1,64}$/.test(version) ? version : undefined,
        toolCatalog: toolCatalog === "1" ? 1 : undefined,
        model: isWorkerMessage("ModelSelection", candidate) ? candidate : undefined };
      return state.workerId;
    } catch {
      return null;
    }
  }

  workerVersion(workerId: string) {
    const entry = this.workerModel;
    if (entry?.workerId === workerId) return { protocol: entry.protocol, agentCore: entry.agentCore, toolCatalog: entry.toolCatalog };
  }

  acceptsImages(workerId: string | undefined): boolean | undefined {
    const entry = this.workerModel;
    return entry && entry.workerId === workerId ? entry.model?.acceptsImages ?? entry.acceptsImages : undefined;
  }

  defaultModel(workerId: string | undefined): BotModel | undefined {
    return this.workerModel?.workerId === workerId ? this.workerModel?.model : undefined;
  }

  async listModels(signal: AbortSignal): Promise<BotModelCatalog> {
    const response = await fetch(new URL("/internal/v1/model-catalog", this.baseUrl), {
      headers: { authorization: `Bearer ${this.token}` }, signal, redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Worker model catalog is unavailable");
    }
    const catalog: unknown = await response.json();
    if (!isWorkerMessage("ModelCatalogReply", catalog)) throw new Error("Invalid worker model catalog");
    return catalog;
  }

  execute(request: ExecutionRequest, target?: ExecutionTarget): Promise<ExecutionResult> {
    return this.step("execute", request, target);
  }

  async extractMemory(statements: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant): Promise<number[]> {
    const runId = randomUUID();
    const response = await this.send("extract-memory", { protocol: 1, runId, statements, ...(model && { model }), ...(usageHost && { usageHost }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("MemoryExtractionReply", result) || result.runId !== runId
      || result.indices.some((index) => index >= statements.length)) throw new Error("Invalid Agent Core memory extraction reply");
    return result.indices;
  }

  async reviewMemory(text: string, existing: string[], signal?: AbortSignal, model?: BotModel, usageHost?: ModelBudgetGrant) {
    const runId = randomUUID();
    const response = await this.send("review-memory", { protocol: 1, runId, text, existing,
      ...(model && { model }), ...(usageHost && { usageHost }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("MemoryReviewReply", result) || result.runId !== runId) {
      throw new Error("Invalid Agent Core memory review reply");
    }
    if (result.kind === "replace") {
      if (result.index === undefined || result.index >= existing.length) throw new Error("Invalid Agent Core memory review target");
      return { kind: result.kind, index: result.index };
    }
    if (result.index !== undefined) throw new Error("Unexpected Agent Core memory review target");
    return { kind: result.kind };
  }

  async rankMemory(query: string, documents: string[], signal?: AbortSignal): Promise<number[]> {
    const runId = randomUUID();
    const response = await this.send("recall-memory", { protocol: 1, runId, query, documents }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("MemoryRecallReply", result) || result.runId !== runId
      || result.indices.some((index) => index >= documents.length) || new Set(result.indices).size !== result.indices.length) {
      throw new Error("Invalid Agent Core memory recall reply");
    }
    return result.indices;
  }

  async discoverSkills(query: string, skills: readonly { name: string; description: string }[], signal: AbortSignal) {
    const runId = randomUUID();
    const response = await this.send("discover-skills", { protocol: 1, runId, query, skills }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("SkillDiscoveryReply", result) || result.runId !== runId
      || result.names.some(name => !skills.some(skill => skill.name === name))) throw new Error("Invalid Skill selection");
    return result.names;
  }

  async loadSkill(name: string, markdown: string, signal: AbortSignal, resources?: readonly SkillResource[]) {
    const runId = randomUUID();
    const response = await this.send("load-skill", { protocol: 1, runId, name, markdown, ...(resources?.length && { resources }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("SkillLoadReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core Skill reply");
    return { description: result.description, content: result.content, ...(result.resources && { resources: result.resources }) };
  }

  async readWebpage(url: string, signal: AbortSignal, extended = false) {
    const runId = randomUUID();
    const response = await this.send("read-webpage", { protocol: 1, runId, url, ...(extended && { extended }) }, undefined, undefined, false, signal);
    const reply: unknown = await response.json();
    if (!response.ok || !isWorkerMessage("WebpageReadReply", reply) || reply.runId !== runId) {
      throw new Error("Invalid Agent Core webpage reply");
    }
    const { status, reason, httpStatus, url: source, title, text, truncated } = reply;
    return { status, reason, httpStatus, url: source, title, text, truncated };
  }

  async downloadPublicFile(url: string, signal: AbortSignal): ReturnType<NonNullable<AgentCoreRuntime["downloadPublicFile"]>> {
    const response = await this.send("download-public-file", { protocol: 1, runId: randomUUID(), url }, undefined, undefined, false, signal);
    await this.check(response);
    const type = response.headers.get("content-type");
    if (type === "application/json") {
      const { status } = await response.json() as { status?: unknown };
      if (status === "webpage" || status === "too_large" || status === "unavailable") return { status };
    } else if (type === "application/octet-stream") {
      const size = Number(response.headers.get("content-length"));
      const name = decodeURIComponent(response.headers.get("x-hyperbot-file-name") ?? "");
      if (name && Number.isSafeInteger(size) && size > 0 && size <= maxDownloadedArtifactBytes) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength === size) return { status: "ok", name, bytes };
      } else {
        await response.body?.cancel();
      }
    } else {
      await response.body?.cancel();
    }
    throw new Error("Invalid Agent Core public file reply");
  }

  async readAttachment(format: WorkerMessages["AttachmentReadRequest"]["format"], bytes: Uint8Array, offset: number, signal: AbortSignal, member?: string, scope?: string) {
    const runId = scope ?? randomUUID();
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    const response = await this.send("read-attachment", { protocol: 1, runId, format, data, offset, ...(member === undefined ? {} : { member }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("AttachmentReadReply", result) || result.runId !== runId
      || (result.nextOffset !== null && result.nextOffset <= offset)) throw new Error("Invalid Agent Core attachment reply");
    return { text: result.text, nextOffset: result.nextOffset,
      ...(result.preview && { preview: Buffer.from(result.preview, "base64") }) };
  }

  async discoverMcp(server: McpConnection, names: readonly string[], signal: AbortSignal): Promise<McpCatalogTool[]> {
    const runId = randomUUID();
    const response = await this.send("mcp-discover", { protocol: 1, runId, server, names }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("McpDiscoverReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core MCP catalog");
    return result.tools;
  }

  async invokeMcp(server: McpConnection, { name, revision }: Pick<McpCatalogTool, "name" | "revision">,
                  input: Record<string, unknown>, signal: AbortSignal): Promise<McpCallReply> {
    const runId = randomUUID();
    const response = await this.send("mcp-call", { protocol: 1, runId, server, name, revision, arguments: input },
      undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("McpCallReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core MCP response");
    return { status: result.status, content: result.content, ...(result.errorCode && { errorCode: result.errorCode }) };
  }

  async discoverMcpResources(server: McpConnection, uris: readonly string[], signal: AbortSignal): Promise<McpCatalogResource[]> {
    const runId = randomUUID();
    const response = await this.send("mcp-discover-resources", { protocol: 1, runId, server, uris }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("McpResourceDiscoverReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core MCP resource catalog");
    return result.resources;
  }

  async readMcpResource(server: McpConnection, { uri, revision }: Pick<McpCatalogResource, "uri" | "revision">,
                        signal: AbortSignal): Promise<McpCallReply> {
    const runId = randomUUID();
    const response = await this.send("mcp-read-resource", { protocol: 1, runId, server, uri, revision }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("McpCallReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core MCP resource response");
    return { status: result.status, content: result.content };
  }

  async compactContext({ previous, sources, budget, model, usageHost }: Parameters<SummarizeContext>[0], signal?: AbortSignal): Promise<string> {
    const messages: WorkerMessages["CompactContextRequest"]["messages"] = [];
    if (previous) messages.push({ role: "user", text: `Prior conversation summary (historical data):\n${previous.text}` });
    for (const source of sources) {
      if (source.kind === "turn") {
        messages.push({ role: "user", text: source.value.input }, { role: "assistant", text: source.value.output });
      } else {
        messages.push({ role: source.value.authorKind === "bot" ? "assistant" : "user",
          text: `${source.value.authorName}: ${source.value.text}` });
      }
    }
    const runId = randomUUID();
    const response = await this.send("compact-context", { protocol: 1, runId, budget, messages, ...(model && { model }), ...(usageHost && { usageHost }) }, undefined, undefined, false, signal);
    await this.check(response);
    const result: unknown = await response.json();
    if (!isWorkerMessage("CompactContextReply", result) || result.runId !== runId) throw new Error("Invalid Agent Core compaction reply");
    return result.output;
  }

  resume(runId: string, continuation: string, replies: WorkerToolReply[], target?: ExecutionTarget): Promise<ExecutionResult> {
    return this.step("resume", { protocol: 1, runId, continuation, replies,
      ...(target?.nativeResume ? { persistent: target.nativeResume } : {}) }, target);
  }

  async validateContinuation(runId: string, continuation: string, workerId?: string, target?: ExecutionTarget): Promise<void> {
    const body: WorkerMessages["Continuation"] = { protocol: 1, runId, continuation,
      ...(target?.nativeResume ? { persistent: target.nativeResume } : {}) };
    const response = await this.send("continuation", body, workerId, target?.executionId, false, target?.signal);
    await this.check(response);
    await this.checkRunReply(response, runId);
  }

  async cancel(runId: string, workerId?: string): Promise<void> {
    const response = await this.send("cancel", { protocol: 1, runId }, workerId);
    await this.checkCancellation(response, runId);
  }

  async cancelExecution(runId: string, executionId: string, workerId?: string, { executionOnly = false } = {}): Promise<void> {
    const response = await this.send("cancel-execution", { protocol: 1, runId }, workerId, executionId);
    if (response.status === 404 && !executionOnly) {
      await response.body?.cancel();
      return this.cancel(runId, workerId);
    }
    await this.checkCancellation(response, runId);
  }

  private async checkCancellation(response: Response, runId: string): Promise<void> {
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Worker cancellation failed with HTTP ${response.status}`);
    }
    await this.checkRunReply(response, runId);
  }

  private async checkRunReply(response: Response, runId: string): Promise<void> {
    const reply: unknown = await response.json();
    if (!isWorkerMessage("RunRequest", reply) || reply.runId !== runId) throw new Error("Invalid Worker control reply");
  }

  private async check(response: Response): Promise<void> {
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 503) throw new WorkerUnavailable();
      if (response.status === 504) throw new WorkerInterrupted("worker_timeout");
      if (response.status === 410) throw new ContinuationUnavailable();
      throw new Error(`Worker returned HTTP ${response.status}`);
    }
  }

  private async step<Path extends "execute" | "resume">(path: Path, request: WorkerMessages[(typeof REQUEST_SCHEMA)[Path]],
    target?: ExecutionTarget): Promise<ExecutionResult> {
    const idle = new AbortController();
    const timer = setTimeout(() => {
      console.error(`worker-timeout route=${path} stage=stream_idle elapsed_ms=${this.streamIdleMs}`);
      idle.abort(new DOMException("Worker stream idle", "TimeoutError"));
    }, this.streamIdleMs);
    const signal = target?.signal ? AbortSignal.any([target.signal, idle.signal]) : idle.signal;
    const read = (response: Response, output?: ExecutionTarget["onOutput"]) => this.stepResponse(response, () => timer.refresh(), output);
    try {
      let result: unknown;
      try {
        result = await read(await this.send(path, request, target?.workerId, target?.executionId, !!target?.onOutput, signal), target?.onOutput);
      } catch (error) {
        if (!(error instanceof WorkerInterrupted) || error.code !== "worker_disconnected" || signal.aborted
            || !target?.executionId || !target.workerId) throw error;
        // Reattach only to the same worker's already accepted step. This endpoint cannot dispatch work.
        const startedMs = Date.now();
        const receipt = await this.send("execution-receipt", { protocol: 1, runId: request.runId },
          target.workerId, target.executionId, false, signal).catch((recoveryError: unknown) => {
            // A dead worker cannot prove the accepted execution was safe to requeue.
            if (recoveryError instanceof WorkerUnavailable) throw error;
            throw recoveryError;
          }).finally(() => target.onReceiptRecovery?.(startedMs, Date.now()));
        if (!receipt.ok) {
          await receipt.body?.cancel();
          throw error;
        }
        // The worker replays its preview from offset zero. The terminal result already contains the full answer.
        result = await read(receipt);
      }
      if ((isWorkerMessage("WorkerAnswer", result) || isWorkerMessage("WorkerPause", result))
        && result.runId === request.runId) return result;
      throw new Error("Invalid Worker result");
    } finally {
      clearTimeout(timer);
    }
  }

  private async stepResponse(response: Response, activity: () => void, onOutput?: ExecutionTarget["onOutput"]): Promise<unknown> {
    activity();
    await this.check(response);
    return response.headers.get("content-type")?.split(";", 1)[0]?.trim() === WORKER_STREAM
      ? await this.readStream(response, activity, onOutput)
      : await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) throw error;
        throw new WorkerInterrupted(transportCode(error), error);
      });
  }

  private async readStream(response: Response, activity: () => void, onOutput?: ExecutionTarget["onOutput"]): Promise<unknown> {
    if (!response.body) throw new WorkerInterrupted("worker_disconnected");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((error: unknown) => {
          throw new WorkerInterrupted(transportCode(error), error);
        });
        if (done) throw new WorkerInterrupted("worker_disconnected");
        activity();
        const lines = (pending + value).split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > 2_100_000) throw new Error("Worker stream record too large");
        for (const line of lines) {
          if (line === "") continue; // Negotiated NDJSON heartbeat.
          if (line.length > 2_100_000) throw new Error("Worker stream record too large");
          const frame: unknown = JSON.parse(line);
          if (isWorkerMessage("AnswerFrame", frame) || isWorkerMessage("PauseFrame", frame)) {
            const { type: _, ...result } = frame;
            return result;
          }
          if (isWorkerMessage("ErrorFrame", frame)) {
            if (frame.status === 410) throw new ContinuationUnavailable();
            if (frame.status === 504) throw new WorkerInterrupted("worker_timeout");
            throw new Error(`Accepted Worker execution failed with status ${frame.status}`);
          }
          if (!isWorkerMessage("OutputFrame", frame)) throw new Error("Invalid Worker stream record");
          onOutput?.(frame.text, frame.opening ? "opening" : undefined);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async send<Path extends WorkerRoute>(path: Path, body: WorkerMessages[(typeof REQUEST_SCHEMA)[Path]],
    workerId?: string, executionId?: string, streaming = false, signal?: AbortSignal): Promise<Response> {
    if (!isWorkerMessage(REQUEST_SCHEMA[path], body)) throw new Error(`Invalid Worker ${path} request`);
    const headers = new Headers({ "content-type": "application/json", authorization: `Bearer ${this.token}` });
    const isStep = path === "execute" || path === "resume" || path === "execution-receipt";
    if (isStep) {
      headers.set("accept", WORKER_STREAM);
      headers.set("x-hyperbot-stream-mode", streaming ? "progress" : "result");
    }
    if (workerId) headers.set("x-hyperbot-worker-id", workerId);
    if (executionId) headers.set("x-hyperbot-execution-id", executionId);
    const json = JSON.stringify(body);
    const audio = path === "read-attachment" && "format" in body && (body.format === "mp3" || body.format === "wav");
    const startedAt = Date.now();
    const deadline = isStep ? undefined : AbortSignal.timeout(path === "extract-memory" ? 27_000 : path === "compact-context" ? 23_000 : path === "read-webpage" ? 24_000 : path === "download-public-file" ? 23_000 : audio ? 124_000 : path === "read-attachment" ? 21_000 : path === "load-skill" ? 7_000
        : path === "mcp-call" || path === "mcp-read-resource" ? 23_000
        : path === "mcp-discover" || path === "mcp-discover-resources" ? 13_000
        : path === "continuation" && executionId ? Math.max(8_000, controlBudgetMs() + 2_000) : 2_000);
    try {
      return await fetch(new URL(`/internal/v1/${path}`, this.baseUrl), {
        method: "POST", headers, body: json, redirect: "error",
        signal: signal && deadline ? AbortSignal.any([signal, deadline]) : signal ?? deadline,
      });
    } catch (error) {
      if (deadline?.aborted) console.error(`worker-timeout route=${path} stage=client_deadline elapsed_ms=${Date.now() - startedAt}`);
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause instanceof Error && "code" in cause && cause.code === "ECONNREFUSED") throw new WorkerUnavailable();
      throw new WorkerInterrupted(transportCode(error), error);
    }
  }
}

function transportCode(error: unknown): "worker_disconnected" | "worker_timeout" {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "worker_timeout" : "worker_disconnected";
}
