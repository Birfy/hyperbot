"""Relieve PA-11 window pressure from large read-only tool payloads before rollover.

When the active request is already over the 80% rollover threshold, shrink oversized
ToolMessages from read-only host tools in place. Paged results keep a result_id so
read_tool_result can fetch more later. Other large read results keep a short preview;
the agent can re-call the read tool if needed. This is execution-managed message editing
at the same safe boundary as window management, not a forbidden ContextEngine offloader.

References (intentionally not ported as ContextEngine processors):
- openJiuwen agent-core PersistentAgent refuses MessageOffloader /
  MessageSummaryOffloader / ToolResultBudgetProcessor on the native window
  (`session_state.offloading_processors`, `PersistentModelCallRail.before_invoke`)
  because those processors rewrite history on model calls and break cacheable
  prefixes / PA-11 switch timing (`persistent_agent/schema/spec.py`).
- agent-core `ToolResultBudgetProcessor` still informs the *algorithm*: skip
  already-offloaded results, shrink until under budget, keep a leading preview.
  `ToolResultWindowProcessor` keeps the newest full results and offloads older
  ones for agent utility; under PA-11 we invert the traversal for prefix cache
  (stub newest first) so earlier prompt bytes stay stable.
- DeepSeek Harness `compaction-tool-result-pruner` trims over-budget tool text
  with a deterministic head + marker + tail once compaction pressure qualifies,
  and keeps originals in an append-only session log. Hyperbot cannot append
  replacement events into PA-11's in-window message list, but the head/tail
  stub shape and pressure-gated trigger are adopted here.
"""

from __future__ import annotations

import json
import re
from copy import deepcopy

from openjiuwen.core.context_engine.context.context_utils import ContextUtils
from openjiuwen.core.foundation.llm import AssistantMessage, ToolMessage
from openjiuwen.harness.persistent_agent.execution.window_management import WindowSwitchManager

from tool_effect_policy import ensure_patched, is_hyperbot_read_only_tool_name

_PROTECTED_TOOL_NAMES = frozenset({"share_file"})
_RESULT_ID = re.compile(r'"result_id"\s*:\s*"([a-f0-9-]{36})"')
# Align with DSH pruner defaults (8192/4096/1024) at a smaller pressure-stub scale:
# stubs must free capacity near the 80% boundary, not merely reshape 8k pages.
_KEEP_HEAD_CHARS = 1_200
_KEEP_TAIL_CHARS = 400
_STUB_MIN_CHARS = 2_400
_PRUNE_MARKER = "\n\n[... Hyperbot tool result middle pruned for window capacity ...]\n\n"
_OFFLOAD_MARKERS = (
    '"status": "offloaded"',
    '"status":"offloaded"',
    "[Hyperbot offloaded the remainder",
    "[... Hyperbot tool result middle pruned",
    "<persisted-output>",
    "<windowed-output>",
)
_patched = False
_original_before_model_request = None


def _as_text(content) -> str | None:
    return content if isinstance(content, str) else None


def _tool_calls(message) -> tuple:
    return tuple(getattr(message, "tool_calls", None) or ())


def _already_offloaded(content: str) -> bool:
    return any(marker in content for marker in _OFFLOAD_MARKERS)


def _head_tail_preview(content: str) -> str:
    """DSH-style deterministic head + marker + tail; never larger than the original."""
    if len(content) <= _KEEP_HEAD_CHARS + _KEEP_TAIL_CHARS:
        return content
    head = content[:_KEEP_HEAD_CHARS]
    tail = content[-_KEEP_TAIL_CHARS:]
    return f"{head}{_PRUNE_MARKER}{tail}"


def _stub_content(content: str, tool_name: str) -> str:
    match = _RESULT_ID.search(content)
    preview = _head_tail_preview(content)
    if match:
        return json.dumps({
            "status": "offloaded",
            "tool": tool_name,
            "result_id": match.group(1),
            "preview": preview,
            "note": (
                "Earlier pages were dropped to free window capacity. "
                "Use read_tool_result with this result_id if more text is needed."
            ),
        }, ensure_ascii=False)
    return (
        f"{preview}\n[Hyperbot offloaded the remainder of this read-only `{tool_name}` result "
        "to free window capacity. Re-run the tool if the full text is still required.]"
    )


def _stub_targets(messages: list) -> list[tuple[int, str, int]]:
    """Return (index, tool_name, size) for oversized read-only ToolMessages, oldest first."""
    ensure_patched()
    pending_names: dict[str, str] = {}
    targets: list[tuple[int, str, int]] = []
    for index, message in enumerate(messages):
        if isinstance(message, AssistantMessage):
            for call in _tool_calls(message):
                call_id = getattr(call, "id", None)
                name = getattr(call, "name", None)
                if isinstance(call_id, str) and isinstance(name, str):
                    pending_names[call_id] = name
            continue
        if not isinstance(message, ToolMessage):
            continue
        call_id = getattr(message, "tool_call_id", None)
        name = pending_names.pop(call_id, None) if isinstance(call_id, str) else None
        if name is None or name in _PROTECTED_TOOL_NAMES or not is_hyperbot_read_only_tool_name(name):
            continue
        content = _as_text(getattr(message, "content", None))
        if content is None or len(content) < _STUB_MIN_CHARS or _already_offloaded(content):
            continue
        targets.append((index, name, len(content)))
    return targets


def stub_large_read_only_tool_messages(
    messages: list,
    *,
    newest_first: bool = False,
    largest_first: bool = False,
    max_stubs: int | None = None,
) -> int:
    """Mutate oversized read-only ToolMessages. Returns how many messages were stubbed.

    By default stubs every eligible message (oldest first). Pressure relief passes
    newest_first=True so earlier cached turns stay byte-stable when recent stubs
    free enough capacity. largest_first mirrors agent-core ToolResultBudgetProcessor
    candidate ordering when callers want size priority within a fixed set.
    """
    targets = _stub_targets(messages)
    if largest_first:
        targets = sorted(targets, key=lambda item: item[2], reverse=True)
    elif newest_first:
        targets = list(reversed(targets))
    stubbed = 0
    for index, name, _size in targets:
        if max_stubs is not None and stubbed >= max_stubs:
            break
        content = _as_text(getattr(messages[index], "content", None))
        if content is None:
            continue
        messages[index].content = _stub_content(content, name)
        stubbed += 1
    if stubbed:
        ContextUtils.invalidate_usage_metadata(messages)
    return stubbed


def _relieve_order(targets: list[tuple[int, str, int]]) -> list[tuple[int, str, int]]:
    """Prefix-preserving order informed by agent-core + DSH.

    Walk from the newest message backward (keep early prompt bytes cacheable),
    and within each pass prefer the largest remaining candidate among the
    still-protected suffix — a synthesis of ToolResultWindowProcessor's
    keep-recent utility and ToolResultBudgetProcessor's largest-first shrink.
    """
    remaining = list(targets)
    ordered: list[tuple[int, str, int]] = []
    while remaining:
        # Newest index wins; ties on index are impossible. Among the newest third
        # of what is left, pick the largest so one stub frees more capacity.
        newest_index = max(item[0] for item in remaining)
        suffix_start = min(item[0] for item in remaining)
        # Prefer candidates in the upper half of the remaining index range.
        mid = (suffix_start + newest_index) // 2
        pool = [item for item in remaining if item[0] >= mid] or remaining
        chosen = max(pool, key=lambda item: (item[2], item[0]))
        ordered.append(chosen)
        remaining.remove(chosen)
    return ordered


def _relieve_if_needed(manager: WindowSwitchManager, ctx) -> int:
    control = manager._context.binding.control
    if manager._prepared is not None or not control.safe_boundary_pending:
        return 0
    if control.pending_window_switch is not None:
        return 0
    if not manager._refresh_rollover_threshold(ctx):
        return 0
    current = manager._count_request(ctx)
    if current is None or current <= manager._rollover_threshold:
        return 0
    context = getattr(ctx, "context", None)
    if context is None or not hasattr(context, "get_messages") or not hasattr(context, "set_messages"):
        return 0
    messages = list(context.get_messages())
    # Work on copies so a failed stub path cannot leave a half-edited window.
    edited = [deepcopy(message) if isinstance(message, ToolMessage) else message for message in messages]
    targets = _relieve_order(_stub_targets(edited))
    if not targets:
        return 0
    stubbed = 0
    rebuild = getattr(ctx, "request_context_rebuild", None)
    for index, name, _size in targets:
        content = _as_text(getattr(edited[index], "content", None))
        if content is None or _already_offloaded(content):
            continue
        edited[index].content = _stub_content(content, name)
        stubbed += 1
        ContextUtils.invalidate_usage_metadata(edited)
        context.set_messages(edited)
        if callable(rebuild):
            rebuild()
        current = manager._count_request(ctx)
        if current is None or current <= manager._rollover_threshold:
            break
    return stubbed


async def _before_model_request(self, ctx):
    try:
        _relieve_if_needed(self, ctx)
    except Exception:  # noqa: BLE001 - pressure relief must never block the native window path
        pass
    return await _original_before_model_request(self, ctx)


def ensure_pressure_relief_patched() -> None:
    """Wrap PA-11's pre-model boundary so oversized read results are stubbed first."""
    global _patched, _original_before_model_request
    ensure_patched()
    if _patched:
        return
    _original_before_model_request = WindowSwitchManager.before_model_request
    WindowSwitchManager.before_model_request = _before_model_request
    _patched = True
