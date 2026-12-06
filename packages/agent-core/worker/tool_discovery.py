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
    catalog = getattr(request, "toolCatalog", None)
    defer_apps = sum(bool(APP_TOOL.fullmatch(tool.name)) for tool in permitted) > 8
    candidates = [
        {"name": tool.name, "description": tool.description, "parameters": tool.parameters}
        for tool in permitted if (catalog or tool.discovery == "deferred" or
                                  (tool.discovery == "auto" and
                                   (tool.name == "computer_shell" or (defer_apps and APP_TOOL.fullmatch(tool.name)))))
    ]
    if catalog:
        candidates.extend(entry.model_dump() for entry in catalog.entries if entry.name not in denied)
    if not candidates:
        return None
    # Hosted runs can search both the submitted catalog and the granted native tools.
    # Keep pagination available as soon as the first tool returns a partial result.
    eager_names = [tool.name for tool in permitted
                   if tool.discovery == "eager" or (tool.name == "read_tool_result" and tool.discovery == "auto")]
    return {"run_id": request.runId, "tools": candidates,
            **({"catalog": {"id": catalog.id, "version": catalog.version}, "eager_names": eager_names,
                "denied_names": sorted(denied)} if catalog else {})}


class HostToolDiscoveryRail(DeepAgentRail):
    """Expose hits by original name so Agent Core's host confirmation still sees the actual call."""

    priority = 130

    def __init__(self, run_id, tools, checkpoint=None, host=None, catalog=None, eager_names=(), denied_names=()):
        super().__init__()
        definitions = [ToolInfo.model_validate(tool) for tool in tools]
        self.definitions = {tool.name: tool for tool in definitions}
        self.names = frozenset(self.definitions)
        self.deferred_names = self.names.difference(eager_names)
        self.denied_names = frozenset(denied_names)
        self.hosted = catalog is not None
        self.searchable = self.definitions
        self.index = BM25ToolIndex.build(definitions)
        self.catalog_names = {tool["name"] for tool in tools if catalog and "schemaDigest" in tool}
        self.host = host
        self.schemas = {}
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
        if self.catalog_names:
            tool.card.description = (
                "Find granted tools by name or action. Use select:tool_a,tool_b to select exact names. "
                "Call each match by its original name on the next turn."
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

    async def load_schemas(self, names):
        requested = sorted(self.catalog_names.intersection(names) - self.schemas.keys())
        for start in range(0, len(requested), 5):
            batch = requested[start:start + 5]
            definitions = await self.host.call("toolSchemas", names=batch)
            self.schemas.update((tool["name"], tool["parameters"]) for tool in definitions if tool["name"] in batch)

    async def search(self, query, limit, session):
        query = query[:500].strip()
        limit = min(limit, 5)
        if query.startswith("select:"):
            names = dict.fromkeys(name.strip() for name in query.removeprefix("select:").split(","))
            results = [self.searchable[name] for name in names if name in self.searchable][:limit]
        else:
            results = self.index.search(query, limit=limit)
        await self.load_schemas(item.name for item in results)
        results = [item for item in results if item.name not in self.catalog_names or item.name in self.schemas]
        if self.checkpoint:
            window, prefix, _ = self.checkpoint
            for item in results:
                await window.set(prefix + item.name, self.run_id)
        if session:
            names = self.discovered(session) | {item.name for item in results}
            session.update_state({self.state_key: {"run_id": self.run_id, "names": sorted(names)}})
        definitions = []
        for item in results:
            parameters = self.schemas.get(item.name, item.parameters)
            if isinstance(parameters, type):
                parameters = parameters.model_json_schema()
            definitions.append(item.model_copy(update={"parameters": parameters}).model_dump(mode="json"))
        return definitions

    async def before_model_call(self, ctx):
        if self.checkpoint:
            window, prefix, resume = self.checkpoint
            if resume:
                matches = await window.get_by_prefix(prefix)
                self.restored = {key[len(prefix):] for key, run in matches.items() if run == self.run_id}
                self.checkpoint = window, prefix, False
        eligible = self.discovered(ctx.session)
        await self.load_schemas(eligible)
        if ctx.inputs.tools:
            if self.hosted:
                # Agent Core can mount its own tools, such as session history,
                # outside the host catalog. Index their current visible schemas too.
                searchable = {**self.definitions, **{
                    tool.name: tool for tool in ctx.inputs.tools
                    if tool.name not in self.names and tool.name not in self.denied_names
                }}
                if searchable != self.searchable:
                    self.searchable = searchable
                    self.index = BM25ToolIndex.build(list(searchable.values()))
            ctx.inputs.tools = [
                tool.model_copy(update={"parameters": self.schemas[tool.name]}) if tool.name in self.schemas else tool
                for tool in ctx.inputs.tools if tool.name not in self.deferred_names
                or (tool.name in eligible and (tool.name not in self.catalog_names or tool.name in self.schemas))
            ]
        target = "a granted tool" if self.catalog_names else "an app action"
        note = (f"Use tool_search when you need {target} absent from the current tool list. "
                "Call the matched tool by its original name on the next model turn. Its configured approval rules apply.")
        if "computer_shell" in self.names:
            note += " For commands that need the Bot computer's persistent task files, search for desktop shell."
        self.builder.add_section(PromptSection(name=DISCOVERY_RAIL, content={"en": note, "cn": note}))
