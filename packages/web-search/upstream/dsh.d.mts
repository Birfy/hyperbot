type Definition = { name: string; description: string; parameters: Record<string, unknown>; version: string; effect: "read" };
type Source = { url: string; title?: string; snippet?: string; publishedAt?: string };
type Result = { sources: Source[]; truncated: boolean };
type Search = (request: { query: string; maxResults: number }, signal: AbortSignal) => Promise<Result>;
export function registerSearch(search: Search): {
  definition: Definition;
  execute(queries: unknown, signal: AbortSignal): Promise<{ result: Result; rendered: string }>;
};
export function nativeProvider(key: () => string | undefined, baseURL?: string): { available(): boolean; search: Search };

export function registerFetch(): { definition: Definition; execute(url: unknown, signal: AbortSignal): Promise<string> };
