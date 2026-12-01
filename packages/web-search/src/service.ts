import { pluginService } from "@hyperbot/runtime";

export interface WebSearchSource { title: string; url: string; snippet: string; date: string }
export interface WebSearchReply { status: "ok" | "unavailable" | "missing_credentials"; sources: WebSearchSource[] }

export interface WebSearchProvider {
  readonly id: string;
  available?(): boolean;
  search(query: string, limit: number, signal: AbortSignal): Promise<WebSearchReply>;
}

export const webSearchService = pluginService<WebSearchProvider>("web-search");
