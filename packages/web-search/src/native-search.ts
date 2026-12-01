import type { HyperbotPlugin } from "@hyperbot/runtime";
import { nativeProvider } from "../upstream/dsh.mjs";
import { webSearchService } from "./service.js";

export function dshDeepSeekSearchPlugin({ apiKey, baseURL }: { apiKey: () => string | undefined; baseURL?: string }): HyperbotPlugin {
  const base = new URL(baseURL ?? "https://api.deepseek.com/anthropic/v1");
  const local = base.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(base.hostname);
  if ((!local && base.protocol !== "https:") || base.username || base.password || base.search || base.hash) {
    throw new Error("Provide an HTTPS Messages API base or an HTTP loopback address");
  }
  return {
    id: "dsh-deepseek-search", version: "1", provides: [webSearchService],
    activate(host) {
      const provider = nativeProvider(apiKey, base.href.replace(/\/+$/, ""));
      host.provide(webSearchService, {
        id: "dsh-deepseek", available: () => provider.available(),
        async search(query, maxResults, signal) {
          if (!provider.available()) return { status: "missing_credentials", sources: [] };
          const result = await provider.search({ query, maxResults }, signal);
          return { status: "ok", sources: result.sources.map(source => ({
            url: source.url, title: source.title || source.url, snippet: source.snippet ?? "", date: source.publishedAt ?? "",
          })) };
        },
      });
    },
  };
}
