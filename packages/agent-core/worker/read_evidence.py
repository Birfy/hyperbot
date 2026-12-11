"""Classify read receipts and nudge the model when lookups stop adding evidence."""

from hashlib import sha256
import json

from openjiuwen.core.foundation.llm import OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA, ToolMessage, UserMessage


RECEIPT_KEY = "hyperbot_read_receipt"
PROGRESS_SOURCE = "hyperbot_read_progress"
RESULT_NAVIGATION = frozenset({"read_tool_result", "search_tool_result", "batch_search_tool_result"})
EMPTY_MESSAGE = "[Hyperbot read receipt: empty result. This lookup returned no evidence.]"
FAILED_MESSAGE = "[Hyperbot read receipt: read failed. Treat this lookup as unavailable evidence.]"
NO_NEW_MESSAGE = "[Hyperbot read receipt: no new evidence. This page repeats content already read or has no extractable text.]"
FINAL_CHECK = (
    "Before giving the final answer, check each explicit question and required field in the user request. "
    "Provide the answer for every item you can support, and identify any item that remains uncertain."
)


def read_tool_names(request):
    catalog = getattr(request, "toolCatalog", None)
    entries = catalog.entries if catalog else ()
    return frozenset(tool.name for tool in (*request.tools, *entries)
                     if tool.effect == "read" and tool.name not in RESULT_NAVIGATION)


def classify_receipt(ok, text, tool=None):
    if not ok:
        return "read_failed", None
    try:
        data = json.loads(text)
    except ValueError:
        data = text.strip()
    if isinstance(data, dict) and data.keys() == {"result"}:
        data = data["result"]
    if data is None or data in ("", "MCP tool completed.", "This MCP resource is empty.", []):
        return "empty", None
    if isinstance(data, dict):
        error = data.get("error")
        status = data.get("status")
        if tool == "fetch_webpage":
            if status in ("unavailable", "invalid_url", "invalid_request"):
                return "read_failed", None
            if status == "retrieval_budget_exhausted":
                return "empty", None
            evidence = data.get("evidence")
            if status == "ok" and isinstance(evidence, dict) and evidence.get("new") == 0:
                return "no_new_evidence", None
        if status in ("error", "failed", "read_failed") or (error and (
                data.get("exists") is False or data.get("isError") is True
                or ("summary" in data and data["summary"] is None) or data.keys() == {"error"})):
            return "read_failed", None
        if any(type(data.get(field)) is int and data[field] == 0 for field in ("total_count", "count")):
            return "empty", None
        for field in ("results", "matches", "facts"):
            if isinstance(data.get(field), list):
                data = data[field]
                if not data:
                    return "empty", None
                break
    fingerprint = sha256(json.dumps(data, sort_keys=True, ensure_ascii=True).encode()).hexdigest()
    return "returned_content", fingerprint


def read_receipt_message(run_id, tool, call_id, ok, text):
    status, fingerprint = classify_receipt(ok, text, tool)
    notice = {"empty": EMPTY_MESSAGE, "read_failed": FAILED_MESSAGE, "no_new_evidence": NO_NEW_MESSAGE}.get(status)
    if notice:
        try:
            payload = json.loads(text)
        except ValueError:
            text = f"{text}\n\n{notice}"
        else:
            # Keep structured tool results parseable and preserve their fields.
            if isinstance(payload, dict) and RECEIPT_KEY not in payload:
                text = json.dumps({**payload, RECEIPT_KEY: notice})
    return ToolMessage(
        tool_call_id=call_id,
        content=text,
        metadata={RECEIPT_KEY: {"run": run_id, "tool": tool, "status": status, "fingerprint": fingerprint}},
    )


def read_progress_notice(messages, run_id):
    # ToolMessage metadata is saved by PersistentAgent and restored across a host tool pause.
    # Keep the reminder after the current tool results and leave recorded receipts intact.
    if not messages or not isinstance(messages[-1], ToolMessage):
        return None
    recent = []
    for message in reversed(messages):
        if message.role == "user" and message.metadata.get(OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA) != PROGRESS_SOURCE:
            break
        if isinstance(message, ToolMessage):
            receipt = message.metadata.get(RECEIPT_KEY)
            if receipt and receipt["run"] == run_id:
                recent.append(receipt)
                if len(recent) == 12:
                    break
    latest = messages[-1].metadata.get(RECEIPT_KEY)
    if not latest or latest["run"] != run_id:
        return None

    seen = set()
    stalled = []
    for receipt in reversed(recent):
        key = receipt["tool"], receipt["fingerprint"]
        if receipt["status"] == "returned_content" and key not in seen:
            stalled.clear()
            seen.add(key)
        else:
            stalled.append(receipt["tool"])
    if len(stalled) not in (2, 4, 8):
        return None

    names = ", ".join(dict.fromkeys(stalled))
    notice = (
        f"Hyperbot read progress: {len(stalled)} consecutive read receipts added no new evidence ({names}). "
        "Stop repeating those lookups for the same fact, including with minor query changes. "
        "If a required fact is still missing, switch to a different tool or source that can resolve it. "
        "If the evidence already answers the request, give the final answer now. "
        "If no useful alternative remains, give a partial answer with the unresolved items."
    )
    return UserMessage(content=notice, metadata={OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA: PROGRESS_SOURCE})
