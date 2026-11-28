import type { ContextFragment, ContextModelInput, ContextSource, ContextStrategy, GroupHistoryMessage, Turn } from "@hyperbot/contracts";

const maximumFragments = 8;
const utf8 = new TextEncoder();

export interface ContextCompressor extends ContextStrategy {
  compact(history: readonly ContextSource[], tokenBudget: number, signal?: AbortSignal): readonly ContextFragment[] | Promise<readonly ContextFragment[]>;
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
