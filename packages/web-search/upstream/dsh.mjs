import { applyWebSearchTool, WEB_SEARCH_MAX_QUERIES, WEB_SEARCH_MAX_RESULTS } from "@deepseek-ai/dsh-tool-web";
import {
  DeepSeekSearchProvider, DEEPSEEK_DEFAULT_MODEL, DEEPSEEK_DEFAULT_BASE_URL, DEEPSEEK_DEFAULT_API_VERSION,
  DEEPSEEK_DEFAULT_MAX_TOKENS, DEEPSEEK_DEFAULT_MAX_USES,
} from "@deepseek-ai/dsh-web-search-deepseek";

// DSH owns the tool definition, argument validation, batch execution, merge and model rendering.
// Hyperbot supplies the authorized search transport and owns the Bot's prompt and tool grants.
export function registerSearch(search, structuredQueryLimit) {
  let tool;
  const context = {
    tools: { register(definition) { tool = definition; } },
    systemPrompt: { getSectionOrder() { return 0; }, section() {} },
    web: { search },
  };
  const maxQueries = structuredQueryLimit ? 4 : WEB_SEARCH_MAX_QUERIES;
  const maxResults = structuredQueryLimit ? maxQueries * structuredQueryLimit : WEB_SEARCH_MAX_RESULTS;
  applyWebSearchTool(context, maxResults, maxQueries, 800, 60_000, false);
  return {
    definition: { name: tool.name, description: tool.description, parameters: tool.parameters, version: "3", effect: "read" },
    async execute(queries, signal) {
      const args = { queries };
      const result = await tool.execute(args, { signal });
      const rendered = tool.output.render(args, result).map(block => block.text).join("\n");
      // Source links remain in the native rendering. Hyperbot owns the reply-format instruction.
      return { result, rendered: rendered.replace(/\n+Cite the relevant URLs above as markdown links in your answer\.\s*$/, "") };
    },
  };
}

export function nativeProvider(apiKey, baseURL = DEEPSEEK_DEFAULT_BASE_URL) {
  return new DeepSeekSearchProvider(() => ({
    apiKey: apiKey()?.trim(), baseURL, model: DEEPSEEK_DEFAULT_MODEL,
    apiVersion: DEEPSEEK_DEFAULT_API_VERSION, maxTokens: DEEPSEEK_DEFAULT_MAX_TOKENS, maxUses: DEEPSEEK_DEFAULT_MAX_USES,
  }));
}
