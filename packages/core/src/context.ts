import type { ContextFragment, ContextModelInput, ContextSource, ContextStrategy, GroupHistoryMessage, Turn } from "@hyperbot/contracts";

const maximumFragments = 8;
const utf8 = new TextEncoder();
export const maxRollingSummarySources = 256;

export type ContextSummary = Extract<ContextFragment, { kind: "summary" }>;
export type SummarizeContext = (input: Readonly<{
  previous?: ContextSummary;
  sources: readonly ContextSource[];
  budget: number;
}>, signal?: AbortSignal) => string | Promise<string>;

export interface ContextCompressor extends ContextStrategy {
  readonly reuseSummary?: true;
  compact(history: readonly ContextSource[], tokenBudget: number, signal?: AbortSignal,
          previous?: ContextSummary): readonly ContextFragment[] | Promise<readonly ContextFragment[]>;
}

export function materializeContext(sources: readonly ContextSource[], fragments: readonly ContextFragment[]): ContextModelInput {
  if (!Array.isArray(fragments) || fragments.length > maximumFragments) throw new Error("Invalid context fragments");
  const byId = new Map(sources.map((source, index) => [source.id, { source, index }]));
  let previous = -1;
  function take(id: string): ContextSource {
    const indexed = byId.get(id);
    if (!indexed || indexed.index <= previous) throw new Error("Context sources must be authorized, unique and in chronological order");
    previous = indexed.index;
    return indexed.source;
  }

  const history: Turn[] = [];
  const groupHistory: GroupHistoryMessage[] = [];
  const historySummaries: string[] = [];
  for (const fragment of fragments) {
    if (fragment?.kind === "summary") {
      if (history.length || groupHistory.length || typeof fragment.text !== "string" || !fragment.text.trim()
        || fragment.text.length > 4_000 || !Array.isArray(fragment.sourceIds) || !fragment.sourceIds.length
        || fragment.sourceIds.length > sources.length) throw new Error("Invalid context summary");
      for (const id of fragment.sourceIds) take(id);
      historySummaries.push(fragment.text.toWellFormed());
    } else if (fragment?.kind === "source") {
      const entry = take(fragment.sourceId);
      if (entry.kind === "turn") history.push(entry.value);
      else groupHistory.push(entry.value);
    } else throw new Error("Unknown context fragment");
  }
  return { history, ...(groupHistory.length ? { groupHistory } : {}), ...(historySummaries.length ? { historySummaries } : {}) };
}

export function estimateContextTokens({ history, groupHistory, historySummaries }: ContextModelInput): number {
  if (!history.length && !groupHistory?.length && !historySummaries?.length) return 0;
  // Use a model-independent upper estimate for byte-based tokenizers.
  return utf8.encode(JSON.stringify({ prior_turns: history,
    ...(groupHistory ? { group_history: groupHistory } : {}), ...(historySummaries ? { history_summaries: historySummaries } : {}) })).length;
}

export class RecentTurns implements ContextCompressor {
  readonly id = "recent-turns";
  readonly version = "1";

  compact(history: readonly ContextSource[], tokenBudget: number): ContextFragment[] {
    let selected: ContextFragment[] = [];
    for (const source of history.slice(-maximumFragments).reverse()) {
      const candidate: ContextFragment[] = [{ kind: "source", sourceId: source.id }, ...selected];
      if (estimateContextTokens(materializeContext(history, candidate)) > tokenBudget) break;
      selected = candidate;
    }
    return selected;
  }
}

function excerpts({ previous, sources, budget }: Parameters<SummarizeContext>[0]): string {
  const clip = (text: string, length: number) => text.length > length ? text.slice(0, length).toWellFormed() + "…" : text;
  const perSource = Math.max(24, Math.floor(budget / Math.min(sources.length || 1, 8) / 2));
  const selected = sources.length > 8 ? [...sources.slice(0, 2), ...sources.slice(-6)] : sources;
  const lines = selected.map(({ kind, value }) => kind === "turn"
    ? `User: ${clip(value.input, perSource)} | Bot: ${clip(value.output, perSource)}`
    : `${value.authorKind === "user" ? "User" : "Bot"} ${value.authorName}: ${clip(value.text, perSource)}`);
  if (previous) lines.unshift(clip(previous.text, Math.floor(budget / 2)));
  return lines.join("\n");
}

/** Keeps exact recent turns and rolls older, authorized turns into one source-linked summary. */
export class RollingSummary implements ContextCompressor {
  readonly reuseSummary = true as const;
  private readonly recent = new RecentTurns();

  constructor(private summarize: SummarizeContext = excerpts, readonly id = "rolling-summary", readonly version = "1") {}

  async compact(history: readonly ContextSource[], budget: number, signal?: AbortSignal,
                previous?: ContextSummary): Promise<ContextFragment[]> {
    signal?.throwIfAborted();
    const exact = this.recent.compact(history, budget);
    if (exact.length === history.length) return exact;
    const summaryBudget = Math.min(4_000, Math.floor(budget / 3));
    if (summaryBudget < 80) return exact;
    const keep = this.recent.compact(history.slice(-(maximumFragments - 1)), budget - summaryBudget);
    const older = history.slice(0, history.length - keep.length).slice(-maxRollingSummarySources);
    const covered = previous?.sourceIds.length ?? 0;
    if (!covered || covered > older.length || !previous?.sourceIds.every((id, index) => older[index].id === id)) {
      previous = undefined;
    }
    const sources = older.slice(previous?.sourceIds.length ?? 0);
    const input = { previous, sources, budget: summaryBudget };
    const text = (!sources.length && previous ? previous.text : await this.summarize(input, signal)).trim();
    signal?.throwIfAborted();
    if (!text) throw new Error("Context summarizer returned an empty result");
    const sourceIds = older.map(({ id }) => id);
    let lower = 1;
    let upper = Math.min(text.length, summaryBudget);
    while (lower <= upper) {
      const size = Math.floor((lower + upper) / 2);
      const summary: ContextSummary = { kind: "summary", sourceIds, text: text.slice(0, size).toWellFormed() };
      if (estimateContextTokens(materializeContext(history, [summary, ...keep])) <= budget) lower = size + 1;
      else upper = size - 1;
    }
    return upper < 1 ? exact : [{ kind: "summary", sourceIds, text: text.slice(0, upper).toWellFormed() }, ...keep];
  }
}
