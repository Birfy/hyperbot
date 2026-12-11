import { hostExecutionBodyLimit, hostExecutionInputLimit, hostExecutionProtectedInstructionsLimit, type BotModel, type HostExecutionRequest, type HostToolCatalogReference, type HostToolSpec } from "@hyperbot/contracts";
import { isWorkerMessage } from "@hyperbot/agent-core";
import { hostExecutionProfiles, type HostExecutionProfile, type HostModelRoute } from "@hyperbot/core";
import type { RuntimeStore } from "@hyperbot/persistence";
import type { Principal } from "@hyperbot/persistence/access";
import type { HyperbotPlugin } from "@hyperbot/runtime";
import type { Queue } from "./run-queue.js";

const reference = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,127}$/;
const isReference = (value: unknown): value is string => typeof value === "string" && reference.test(value);
const isText = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= limit && value.isWellFormed();

function fields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function catalogReference(value: unknown): HostToolCatalogReference | undefined {
  if (fields(value, ["id", "version"]) && isReference(value.id) && isReference(value.version)) {
    return { id: value.id, version: value.version };
  }
}

function modelSelection(value: unknown): BotModel | undefined {
  if (fields(value, ["id", "acceptsImages"]) && typeof value.id === "string" && modelId.test(value.id)
    && typeof value.acceptsImages === "boolean") return { id: value.id, acceptsImages: value.acceptsImages };
}

function submittedTools(value: unknown): HostToolSpec[] | undefined {
  if (!Array.isArray(value)) return;
  const names = new Set(["tool_search", "read_tool_result"]);
  const tools: HostToolSpec[] = [];
  for (const raw of value as unknown[]) {
    if (!fields(raw, ["name", "description", "parameters", "discover", "concurrencySafe"])) return;
    const { discover, concurrencySafe, ...tool } = raw;
    const definition = { ...tool, version: "1", effect: "read" };
    if (!isWorkerMessage("ToolDefinition", definition)
      || (discover !== undefined && typeof discover !== "boolean")
      || (concurrencySafe !== undefined && typeof concurrencySafe !== "boolean")
      || names.has(definition.name) || !isText(definition.description, 5000)) return;
    const { name, description, parameters } = definition;
    names.add(name);
    tools.push({ name, description, parameters, ...(discover === true && { discover }), ...(concurrencySafe === true && { concurrencySafe }) });
  }
  return tools;
}

function parseRequest(value: unknown): HostExecutionRequest | undefined {
  if (!fields(value, ["version", "externalId", "input", "modelRoute", "model", "toolCatalog", "tools", "context", "budget", "toolResultLimits"]) || value.version !== 1
    || !isReference(value.externalId) || !isText(value.input, hostExecutionInputLimit)) return;
  const { context, budget, modelRoute, toolResultLimits } = value;
  if (modelRoute !== undefined && !isReference(modelRoute)) return;
  const model = modelSelection(value.model);
  if (value.model !== undefined && !model) return;
  const toolCatalog = catalogReference(value.toolCatalog);
  if (value.toolCatalog !== undefined && !toolCatalog) return;
  const tools = submittedTools(value.tools);
  if (value.tools !== undefined && (!toolCatalog || !tools)) return;
  if (!fields(context, ["revision", "history", "protectedInstructions", "windowTokens"]) || !isReference(context.revision)
    || !Array.isArray(context.history) || context.history.length > 256) return;
  const { protectedInstructions, windowTokens } = context;
  if (windowTokens !== undefined && (typeof windowTokens !== "number" || !Number.isSafeInteger(windowTokens)
    || windowTokens <= 0)) return;
  if (protectedInstructions !== undefined && !isText(protectedInstructions, hostExecutionProtectedInstructionsLimit)) return;
  const ids = new Set<string>();
  const history: HostExecutionRequest["context"]["history"][number][] = [];
  for (const turn of context.history as unknown[]) {
    if (!fields(turn, ["id", "input", "output"]) || !isReference(turn.id) || ids.has(turn.id)
      || !isText(turn.input, hostExecutionInputLimit) || !isText(turn.output, 64_000)) return;
    ids.add(turn.id);
    history.push({ id: turn.id, input: turn.input, output: turn.output });
  }
  let maxModelCalls: number | undefined;
  if (budget !== undefined) {
    if (!fields(budget, ["maxModelCalls"]) || typeof budget.maxModelCalls !== "number"
      || !Number.isSafeInteger(budget.maxModelCalls) || budget.maxModelCalls < 0 || budget.maxModelCalls > 1024) return;
    maxModelCalls = budget.maxModelCalls;
  }
  let parsedToolResultLimits: HostExecutionRequest["toolResultLimits"] | undefined;
  if (toolResultLimits !== undefined) {
    if (!fields(toolResultLimits, ["inlineLimit", "pageSize"])) return;
    const { inlineLimit, pageSize } = toolResultLimits;
    if (inlineLimit !== undefined && (typeof inlineLimit !== "number" || !Number.isSafeInteger(inlineLimit)
      || inlineLimit < 1_024 || inlineLimit > 28_672)) return;
    if (pageSize !== undefined && (typeof pageSize !== "number" || !Number.isSafeInteger(pageSize)
      || pageSize < 512 || pageSize > 24_576)) return;
    if (inlineLimit !== undefined || pageSize !== undefined) {
      parsedToolResultLimits = {
        ...(inlineLimit !== undefined && { inlineLimit }),
        ...(pageSize !== undefined && { pageSize }),
      };
    }
  }
  const request: HostExecutionRequest = {
    version: 1, externalId: value.externalId, input: value.input,
    ...(modelRoute !== undefined && { modelRoute }),
    ...(model && { model }),
    ...(toolCatalog && { toolCatalog }),
    context: { revision: context.revision, history, ...(protectedInstructions !== undefined && { protectedInstructions }),
      ...(windowTokens !== undefined && { windowTokens }) },
    ...(maxModelCalls !== undefined && { budget: { maxModelCalls } }),
    ...(parsedToolResultLimits && { toolResultLimits: parsedToolResultLimits }),
  };
  if (Buffer.byteLength(JSON.stringify(request)) > hostExecutionBodyLimit) return;
  if (tools === undefined) return request;
  const submission = { ...request, tools };
  if (Buffer.byteLength(JSON.stringify(submission)) <= hostExecutionBodyLimit) return submission;
}

export function parseHostWait(value: unknown) {
  if (!fields(value, ["kind", "reference", "request", "timeoutMs"])) throw new Error("Invalid host tool wait");
  const timeoutMs = value.timeoutMs ?? 60 * 60_000;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 24 * 60 * 60_000) {
    throw new Error("Invalid host tool wait deadline");
  }
  if ((value.kind === "job" || value.kind === "approval" || value.kind === "invocation")
    && isReference(value.reference) && value.request === undefined) {
    return { kind: value.kind, reference: value.reference, timeoutMs } as const;
  }
  if (value.kind === "child" && value.reference === undefined) {
    const request = parseRequest(value.request);
    if (request) return { kind: "child" as const, request, timeoutMs };
  }
  throw new Error("Invalid host tool wait request");
}

function bindModelRoutes(routes: readonly HostModelRoute[]): readonly HostModelRoute[] {
  const ids = new Set<string>();
  return Object.freeze(routes.map(({ id, version, baseUrl, apiKey, model, mode = "fixed" }): HostModelRoute => {
    const url = typeof baseUrl === "string" && URL.parse(baseUrl);
    const loopback = url && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
    if (!isReference(id) || !isReference(version) || ids.has(id) || !url || (url.protocol !== "https:" && !loopback)
      || url.username || url.password || url.search || url.hash || url.href.length > 2048
      || typeof apiKey !== "string" || !/^[\x21-\x7e]{1,2048}$/.test(apiKey)) {
      throw new Error("Invalid or duplicate trusted host model route");
    }
    ids.add(id);
    const connection = { id, version, baseUrl: url.href, apiKey };
    if (mode === "execution" && model === undefined) return Object.freeze({ ...connection, mode });
    const selection = modelSelection(model);
    if (mode === "fixed" && selection) return Object.freeze({ ...connection, model: Object.freeze(selection) });
    throw new Error("Invalid model selection for trusted host model route");
  }));
}

export function trustedHostExecutionPlugin(profiles: readonly HostExecutionProfile[]): HyperbotPlugin {
  const subjects = new Set<string>();
  const ids = new Set<string>();
  const bindings = profiles.map((profile) => {
    const { id, version, botId, appId, userId, modelRoutes = [], toolCatalogs = [], submittedToolCatalogs = [] } = profile;
    const subject = JSON.stringify([appId, userId]);
    if (![id, version, botId, userId].every(isReference) || (appId !== null && !isReference(appId))
      || subjects.has(subject) || ids.has(id)) throw new Error("Invalid or duplicate trusted host execution profile");
    subjects.add(subject);
    ids.add(id);
    const catalogKeys = new Set<string>();
    const bindCatalog = (value: HostToolCatalogReference) => {
      const catalog = catalogReference(value);
      const key = JSON.stringify(catalog);
      if (!catalog || catalogKeys.has(key)) throw new Error("Invalid or duplicate trusted host tool catalog");
      catalogKeys.add(key);
      return Object.freeze(catalog);
    };
    return Object.freeze({ id, version, botId, appId, userId, modelRoutes: bindModelRoutes(modelRoutes),
      toolCatalogs: Object.freeze(toolCatalogs.map(bindCatalog)), submittedToolCatalogs: Object.freeze(submittedToolCatalogs.map(bindCatalog)) });
  });
  return {
    id: hostExecutionProfiles.id, version: "1", provides: [hostExecutionProfiles],
    activate(host) { host.provide(hostExecutionProfiles, Object.freeze(bindings)); },
  };
}

export function createHostExecutions(store: RuntimeStore, queue: Pick<Queue, "wake" | "cancel">, shutdown: AbortSignal) {
  if (!store.enqueueHostExecution || !store.getHostExecution || !store.executionEventPage || !store.canSubmitHostExecution) return;
  const enqueue = store.enqueueHostExecution.bind(store);
  const get = store.getHostExecution.bind(store);
  const read = store.executionEventPage.bind(store);
  const canSubmit = store.canSubmitHostExecution.bind(store);
  const resolveTool = store.resolveHostTool?.bind(store);
  const claimTool = store.claimHostTool?.bind(store);
  const retry = store.retryHostExecution?.bind(store);
  return {
    canSubmit,
    get,
    submit(value: unknown, principal: Principal) {
      if (!canSubmit(principal)) return "host_execution_forbidden" as const;
      const request = parseRequest(value);
      if (!request) return "invalid_host_execution" as const;
      const result = enqueue(request, principal);
      if (typeof result === "object" && result.created) queue.wake();
      return result;
    },
    cancel(externalId: string, principal: Principal, expectedAttempt?: number) {
      if (expectedAttempt !== undefined && (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 0)) {
        return "invalid_run_attempt" as const;
      }
      const execution = get(externalId, principal);
      if (!execution) return undefined;
      const result = store.cancelRun(execution.run, expectedAttempt);
      if (result === "attempt_changed") return "run_attempt_changed" as const;
      for (const stopped of result.stopped) queue.cancel(stopped.runId, stopped.pause);
      return get(externalId, principal);
    },
    retry(externalId: string, principal: Principal, expectedAttempt: number) {
      if (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 0) return "invalid_run_attempt" as const;
      if (!retry) return "host_retry_unavailable" as const;
      const result = retry(externalId, principal, expectedAttempt);
      if (typeof result === "object" && result.created) queue.wake();
      return result;
    },
    events(externalId: string, cursor: number, principal: Principal) {
      const execution = get(externalId, principal);
      return execution && read(execution.run.id, cursor, principal);
    },
    subscribe(externalId: string, cursor: number, principal: Principal, signal?: AbortSignal) {
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new RangeError("Invalid execution event cursor");
      const control = signal ? AbortSignal.any([signal, shutdown]) : shutdown;
      const execution = !control.aborted && get(externalId, principal);
      if (!execution) return undefined;
      const { id } = execution.run;
      return (async function* () {
        while (!control.aborted && get(externalId, principal)) {
          const page = read(id, cursor, principal);
          if (!page) return;
          for (const event of page.events) {
            if (control.aborted || !get(externalId, principal)) return;
            cursor = event.id;
            yield event;
          }
          if (page.more) continue;
          if (page.terminal) return;
          await store.eventUpdates.wait(`run:${id}`, control, 120);
        }
      })();
    },
    resolveTool(externalId: string, callId: string, value: unknown, principal: Principal) {
      if (!resolveTool) return "host_tool_wait_unavailable" as const;
      if (!isReference(callId) || !fields(value, ["ok", "content", "claimant"]) || typeof value.ok !== "boolean"
        || (value.claimant !== undefined && !isReference(value.claimant))
        || typeof value.content !== "string" || !value.content.isWellFormed() || Buffer.byteLength(value.content) > 128_000) {
        return "invalid_host_tool_resolution" as const;
      }
      const result = resolveTool(externalId, callId, principal, { ok: value.ok, content: value.content,
        ...(value.claimant !== undefined && { claimant: value.claimant }) });
      if (typeof result === "object") queue.wake();
      return result;
    },
    claimTool(externalId: string, callId: string, claimant: unknown, principal: Principal) {
      if (!isReference(callId) || !isReference(claimant)) return "invalid_host_tool_claim" as const;
      return claimTool?.(externalId, callId, principal, claimant);
    },
  };
}
