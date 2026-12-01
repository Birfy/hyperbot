import type { HyperbotPlugin } from "@hyperbot/runtime";
import { webSearchService, type WebSearchReply } from "./service.js";

export function deepSeekSearchPlugin(options: { apiKey: () => string | undefined; baseURL?: string | URL; fetch?: typeof fetch }): HyperbotPlugin {
  const endpoint = new URL(options.baseURL ?? "https://api.deepseek.com");
  const loopback = endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((!loopback && endpoint.protocol !== "https:") || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Search Base URL must use HTTPS or loopback HTTP and contain no credentials, query, or fragment");
  }
  const path = endpoint.pathname.replace(/\/+$/, "");
  endpoint.pathname = `${path}${path.endsWith("/v1") ? "" : "/v1"}/tools/search`;
  const request = options.fetch ?? fetch;
  return {
    id: "deepseek-search-api", version: "1", provides: [webSearchService],
    activate(host) {
      const key = () => options.apiKey()?.trim();
      host.provide(webSearchService, {
        id: "deepseek-search-api",
        available: () => Boolean(key()),
        async search(query, limit, signal): Promise<WebSearchReply> {
          const apiKey = key();
          if (!apiKey) return { status: "missing_credentials", sources: [] };
          const response = await request(endpoint.href, {
            method: "POST", redirect: "error", signal,
            headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({ query, count: limit, need_content: false }),
          });
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            return { status: "unavailable", sources: [] };
          }
          const chunks = [];
          let bytes = 0;
          // Bound the decoded upstream body before parsing provider-controlled JSON.
          for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > 256 * 1024) return { status: "unavailable", sources: [] };
            chunks.push(chunk);
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { results?: unknown } | null;
          if (!Array.isArray(body?.results)) return { status: "unavailable", sources: [] };
          const sources = body.results.slice(0, limit).flatMap((item: unknown) => {
            if (!item || typeof item !== "object" || !("title" in item) || typeof item.title !== "string"
              || !("url" in item) || typeof item.url !== "string") return [];
            const snippet = "snippet" in item && typeof item.snippet === "string" ? item.snippet : "";
            const date = "date" in item && typeof item.date === "string" ? item.date : "";
            return [{ title: item.title, url: item.url, snippet, date }];
          });
          return { status: "ok", sources };
        },
      });
    },
  };
}
