"""Discover host-authorized tools with Agent Core's search tool and BM25 index."""

import re

from openjiuwen.core.foundation.tool import ToolInfo
from openjiuwen.core.single_agent.prompts.builder import PromptSection
from openjiuwen.harness.rails.base import DeepAgentRail
from openjiuwen.harness.tools.tool_discovery.bm25 import BM25ToolIndex
from openjiuwen.harness.tools.tool_discovery.tool_search import ToolSearchTool


DISCOVERY_RAIL = "hyperbot_tool_discovery"
SEARCH = ToolSearchTool.TOOL_NAME
APP_TOOL = re.compile(r"[A-Z][A-Z0-9]+_[A-Z0-9_]+")


def discovery_params(request):
    denied = set(request.runHooks.deniedTools) if request.runHooks else set()
    if any(tool.name == SEARCH for tool in request.tools) or SEARCH in denied:
        return None
    permitted = [tool for tool in request.tools if tool.name not in denied]
    defer_apps = sum(bool(APP_TOOL.fullmatch(tool.name)) for tool in permitted) > 8
    candidates = [
        {"name": tool.name, "description": tool.description, "parameters": tool.parameters}
        for tool in permitted if tool.name == "computer_shell" or (defer_apps and APP_TOOL.fullmatch(tool.name))
    ]
    if not candidates:
        return None
    return {"run_id": request.runId, "tools": candidates}


class HostToolDiscoveryRail(DeepAgentRail):
    """Expose hits by original name so Agent Core's host confirmation still sees the actual call."""

    priority = 130

    def __init__(self, run_id, tools, checkpoint=None):
        super().__init__()
        self.names = frozenset(tool["name"] for tool in tools)
        self.index = BM25ToolIndex.build([ToolInfo.model_validate(tool) for tool in tools])
        self.state_key = "hyperbot_tool_search"
        self.run_id = run_id
        self.checkpoint = checkpoint
        self.restored = set()

    def init(self, agent):
        tool = ToolSearchTool(self.search, language="en", agent_id=self.run_id)
        tool.card.description = (
            "Find approved app tools by app name and action. Matching tools become callable "
            "by their original names. Try an English action and app name if the first query finds nothing."
        )
        if "computer_shell" in self.names:
            tool.card.description += (
                " Search for desktop shell to reuse files on the Bot computer across steps"
                " or to query a specific public API when the webpage reader cannot supply the needed fields."
            )
        self.card = tool.card
        result = agent.ability_manager.add_ability(tool.card, tool)
        if not result.added:
            raise RuntimeError("Could not register Agent Core tool search")
        self.builder = agent.system_prompt_builder

    def uninit(self, agent):
        if agent.ability_manager.get(SEARCH) is self.card:
            agent.ability_manager.remove_ability(SEARCH)

    def discovered(self, session):
        state = session.get_state(self.state_key) if session else None
        current = set(state["names"]) if isinstance(state, dict) and state.get("run_id") == self.run_id else set()
        return (self.restored | current) & self.names

    async def search(self, query, limit, session):
        results = self.index.search(query[:500], limit=min(limit, 5))
        if self.checkpoint:
            window, prefix, _ = self.checkpoint
            for item in results:
                await window.set(prefix + item.name, self.run_id)
        if session:
            names = self.discovered(session) | {item.name for item in results}
            session.update_state({self.state_key: {"run_id": self.run_id, "names": sorted(names)}})
        return [item.model_dump(mode="json") for item in results]

    async def before_model_call(self, ctx):
        if self.checkpoint:
            window, prefix, resume = self.checkpoint
            if resume:
                matches = await window.get_by_prefix(prefix)
                self.restored = {key[len(prefix):] for key, run in matches.items() if run == self.run_id}
                self.checkpoint = window, prefix, False
        eligible = self.discovered(ctx.session)
        if ctx.inputs.tools:
            ctx.inputs.tools = [tool for tool in ctx.inputs.tools if tool.name not in self.names or tool.name in eligible]
        note = ("Use tool_search when you need an app action absent from the current tool list. "
                "Call the matched tool by its original name on the next model turn. Its configured approval rules apply.")
        if "computer_shell" in self.names:
            note += " For commands that need the Bot computer's persistent task files, search for desktop shell."
        self.builder.add_section(PromptSection(name=DISCOVERY_RAIL, content={"en": note, "cn": note}))
