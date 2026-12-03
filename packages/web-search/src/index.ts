import { agentServices, toolServices, type ScopedToolProvider, type ToolProvider } from "@hyperbot/core";
import { persistenceServices } from "@hyperbot/persistence/ports";
import { type HyperbotPlugin } from "@hyperbot/runtime";
import { webSearchService } from "./service.js";
import { searchTool as registerDshSearch } from "./search-tool.js";
import { ResearchSessions, trimResearchCache } from "./research-progress.js";

import { fetchPages, pageTool } from "./page-tool.js";

export { dshDeepSeekSearchPlugin } from "./native-search.js";
export { deepSeekSearchPlugin } from "./deepseek.js";
export { webSearchService, type WebSearchProvider, type WebSearchReply, type WebSearchSource } from "./service.js";

export function webSearchToolPlugin({ nativeReader = false, searchQueries = 12, fetchedPages = 16, dshOutput = false } = {}): HyperbotPlugin {
  const validBudget = (value: number) => value === Infinity || (Number.isSafeInteger(value) && value > 0);
  if (!validBudget(searchQueries) || !validBudget(fetchedPages)) {
    throw new Error("Research budgets must be positive integers or Infinity");
  }
  return {
    id: "web-search-tool", version: "1",
    requires: nativeReader ? [webSearchService, agentServices.runtime] : [webSearchService],
    optional: nativeReader ? [persistenceServices.store] : [agentServices.runtime, persistenceServices.store],
    contributes: [toolServices.registered, toolServices.scoped],
    activate(host) {
      const provider = host.require(webSearchService);
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,52}$/.test(provider.id) || typeof provider.search !== "function") {
        throw new Error("Web search requires a provider with a stable ID and a search method");
      }
      const search = registerDshSearch(provider, searchQueries, dshOutput);
      const runtime = host.get(agentServices.runtime);
      const readPage = nativeReader ? runtime?.readWebpage?.bind(runtime) : undefined;
      const download = runtime?.downloadPublicFile?.bind(runtime);
      const store = host.get(persistenceServices.store);
      const definition = {
        name: "download_public_file", version: "1", effect: "read",
        description: "Save a file from a direct public HTTP(S) link (up to 32 MiB) as a private task attachment for the conversation. Use for PDFs and other files without opening the desktop. On an unavailable or oversized download, give the user the original link. Use fetch_webpage for webpage text.",
        parameters: { type: "object", properties: { url: { type: "string", minLength: 1, maxLength: 2048 } },
          required: ["url"], additionalProperties: false },
      } as const;
      const downloads: ScopedToolProvider = {
        implementation: { id: "public-file-download", version: "1" },
        definitions: ({ botId }) => download && store?.tools.enabled(botId).has("web_search")
          ? [{ definition, binding: "web_search" }] : [],
        async execute(_tool, { url }, { signal }) {
          if (!download || typeof url !== "string") throw new Error("Public file download is unavailable");
          const result = await download(url, signal);
          if (result.status !== "ok") return { content: JSON.stringify({ status: result.status }) };
          return { content: "The public file was downloaded and attached to this task.",
            artifact: { name: result.name, mediaType: "application/octet-stream", bytes: result.bytes } };
        },
      };
      host.contribute(toolServices.scoped, downloads);
      if (nativeReader && !readPage) throw new Error("The Agent Core runtime does not provide webpage reading");
      const sessions = nativeReader ? new ResearchSessions() : undefined;
      const searchTool: ToolProvider = {
        implementation: { id: `web-search-${provider.id}`, version: "3" },
        definitions: () => readPage ? [search.definition, pageTool] : [search.definition],
        available: name => name === pageTool.name ? !!readPage : provider.available?.() ?? true,
        timeoutMs: (name, parameters) => name === pageTool.name && Array.isArray(parameters.urls) ? 105_000 : undefined,
        async execute(name, parameters, { signal, runId }) {
          const progress = sessions?.forRun(runId);
          try {
            if (name === pageTool.name && readPage && progress) {
              return await fetchPages(readPage, progress, fetchedPages, parameters, signal);
            }
            return await search.execute(parameters.queries, signal, progress);
          } finally {
            if (progress && searchQueries === Infinity) {
              trimResearchCache(progress.searches, 128);
              trimResearchCache(progress.sources, 2048);
            }
            if (progress && fetchedPages === Infinity) trimResearchCache(progress.pages, 128);
          }
        },
      };
      host.contribute(toolServices.registered, searchTool);
    },
  };
}
