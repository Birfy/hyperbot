"""Map Hyperbot tool effects onto PersistentAgent PA-11 retention.

PersistentAgent refuses ContextEngine offloaders (MessageSummaryOffloader and friends)
because they break cacheable prefixes and window timing. Host MCP / paging tools are still
outside Agent Core's built-in read-only allowlist, so their ToolMessages were treated as
unconfirmed writes and became must-keep evidence at rollover. When those blobs exceeded 40%
of the model window, PA-11 paused with context_unfit instead of archiving them.

Hyperbot already labels tools with effect=read|write|.... Treat effect=read host tools
(and always-on helpers such as read_tool_result) as read-only for retention so rollover can
drop them from the new window after the old window is archived.
"""

from __future__ import annotations

from openjiuwen.harness.persistent_agent.execution import window_management
from openjiuwen.harness.persistent_agent.tools import effect_policy

# Hyperbot helpers that never mutate workspace or host state for PA-11 purposes.
_ALWAYS_READ_ONLY = frozenset({"read_tool_result", "tool_search"})
_READ_EFFECTS = frozenset({"read"})
_registered: set[str] = set()
_patched = False


def _is_read_only_tool_name(tool_name: str | None) -> bool:
    if not isinstance(tool_name, str) or not tool_name:
        return False
    if tool_name in effect_policy.READ_ONLY_TOOL_ALLOWLIST:
        return True
    return tool_name in _ALWAYS_READ_ONLY or tool_name in _registered


def ensure_patched() -> None:
    """Install the retention classifier into Agent Core's imported call sites."""
    global _patched
    if _patched:
        return
    effect_policy.is_read_only_tool_name = _is_read_only_tool_name
    window_management.is_read_only_tool_name = _is_read_only_tool_name
    _patched = True


def registered_read_only_tool_names() -> frozenset[str]:
    ensure_patched()
    return frozenset(_ALWAYS_READ_ONLY | _registered)


def clear_registered_read_only_tool_names() -> None:
    _registered.clear()


def register_read_only_tool_names(names) -> None:
    ensure_patched()
    for name in names:
        if isinstance(name, str) and name.strip():
            _registered.add(name.strip())


def configure_read_only_tools_from_request(request) -> None:
    """Refresh the process-local read-only set from this run's granted tools and catalog."""
    ensure_patched()
    names = set(_ALWAYS_READ_ONLY)
    for tool in getattr(request, "tools", ()) or ():
        if getattr(tool, "effect", None) in _READ_EFFECTS and isinstance(getattr(tool, "name", None), str):
            names.add(tool.name)
    catalog = getattr(request, "toolCatalog", None)
    entries = getattr(catalog, "entries", None) if catalog is not None else None
    if entries:
        for entry in entries:
            if getattr(entry, "effect", None) in _READ_EFFECTS and isinstance(getattr(entry, "name", None), str):
                names.add(entry.name)
    _registered.clear()
    _registered.update(names)


def is_hyperbot_read_only_tool_name(tool_name: str | None) -> bool:
    ensure_patched()
    return _is_read_only_tool_name(tool_name)
