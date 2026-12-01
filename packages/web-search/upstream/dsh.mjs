import { Worker } from "node:worker_threads";
import { applyWebFetchTool, applyWebSearchTool, WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS } from "@deepseek-ai/dsh-tool-web";
import {
  DeepSeekSearchProvider, DEEPSEEK_DEFAULT_MODEL, DEEPSEEK_DEFAULT_BASE_URL, DEEPSEEK_DEFAULT_API_VERSION,
  DEEPSEEK_DEFAULT_MAX_TOKENS, DEEPSEEK_DEFAULT_MAX_USES,
} from "@deepseek-ai/dsh-web-search-deepseek";

// DSH owns the tool definition, argument validation, batch execution, merge and model rendering.
// Hyperbot supplies the authorized search transport and owns the Bot's prompt and tool grants.
export function registerSearch(search) {
  let tool;
  const context = {
    tools: { register(definition) { tool = definition; } },
    systemPrompt: { getSectionOrder() { return 0; }, section() {} },
    web: { search },
  };
  applyWebSearchTool(context, WEB_SEARCH_MAX_RESULTS, WEB_SEARCH_MAX_QUERIES, 800, 60_000, false);
  return {
    definition: { name: tool.name, description: tool.description, parameters: tool.parameters, version: "3", effect: "read" },
    async execute(queries, signal) {
      const args = { queries };
      const result = await tool.execute(args, { signal });
      const rendered = tool.output.render(args, result).map(block => block.text).join("\n");
      return { result, rendered };
    },
  };
}

export function nativeProvider(apiKey, baseURL = DEEPSEEK_DEFAULT_BASE_URL) {
  return new DeepSeekSearchProvider(() => ({
    apiKey: apiKey()?.trim(), baseURL, model: DEEPSEEK_DEFAULT_MODEL,
    apiVersion: DEEPSEEK_DEFAULT_API_VERSION, maxTokens: DEEPSEEK_DEFAULT_MAX_TOKENS, maxUses: DEEPSEEK_DEFAULT_MAX_USES,
  }));
}

export function registerFetch() {
  let tool;
  const ctx = {
    tools: { register(definition) { tool = definition; } },
    systemPrompt: { getSectionOrder() { return 0; }, section() {} },
    web: { fetch: ({ url }, signal) => publicPage(url, signal) },
  };
  applyWebFetchTool(ctx, 20_000, 100_000);
  return {
    definition: { name: tool.name, description: tool.description, parameters: tool.parameters, version: "1", effect: "read" },
    async execute(url, signal) {
      const args = { url };
      const result = await tool.execute(args, { signal });
      return tool.output.render(args, result).map(block => block.text).join("\n");
    },
  };
}

function publicPage(url, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  deadline.throwIfAborted();
  const worker = new Worker(new URL("./public-fetch-worker.mjs", import.meta.url), { workerData: url, env: {}, execArgv: [] });
  return new Promise((resolve, reject) => {
    const abort = () => reject(deadline.reason);
    deadline.addEventListener("abort", abort, { once: true });
    worker.once("message", msg => msg.page ? resolve(msg.page) : reject(new Error(msg.error)));
    worker.once("error", reject);
    worker.once("exit", () => { deadline.removeEventListener("abort", abort); reject(new Error("Fetch worker exited")); });
  }).finally(() => worker.terminate());
}
