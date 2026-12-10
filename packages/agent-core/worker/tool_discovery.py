"""Discover host-authorized tools with Agent Core's search tool and BM25 index."""

from asyncio import Lock
import json
import re

from openjiuwen.core.foundation.tool import ToolInfo
from openjiuwen.core.single_agent.prompts.builder import PromptSection
from openjiuwen.harness.rails.base import DeepAgentRail
from openjiuwen.harness.tools.base_tool import ToolOutput
from openjiuwen.harness.tools.tool_discovery.bm25 import BM25ToolIndex
from openjiuwen.harness.tools.tool_discovery.tool_search import ToolSearchTool

from read_evidence import FINAL_CHECK


DISCOVERY_RAIL = "hyperbot_tool_discovery"
SEARCH = ToolSearchTool.TOOL_NAME
APP_TOOL = re.compile(r"[A-Z][A-Z0-9]+_[A-Z0-9_]+")
MCP_PREFIX = re.compile(r"mcp(?:__[a-zA-Z0-9_-]+?__|_[a-zA-Z0-9-]+_)")
CATALOG_CHAR_LIMIT = 4000
CATALOG_PAGE_SIZE = 15
DISCOVERY_GUIDANCE = (
    "Answer directly whenever available evidence or reliable knowledge is sufficient. "
    "When a tool is needed and the action is missing from the current tool list, "
    "use tool_search to load the exact tool for that action. "
    "Use select:name_a,name_b to load multiple names from the deferred tool catalog in one call. "
    "If the next action is still missing, search for it separately by name or focused English keywords. "
    "If a lookup returns no evidence, try a different available action or source. "
    "Call each loaded tool by its original name on the next model turn. Its configured approval rules apply. "
    + FINAL_CHECK
)


class HostToolSearchTool(ToolSearchTool):
    def __init__(self, rail):
        super().__init__(rail.search, language="en", agent_id=rail.run_id)
        self.catalog = rail.catalog

    async def invoke(self, inputs, **kwargs):
        query = (inputs or {}).get("query")
        if isinstance(query, str) and query.startswith("list:"):
            group, _, page = query[5:].partition(":")
            return ToolOutput(success=True, data={"listing": self.catalog.page(group, page)})
        return await super().invoke(inputs, **kwargs)

    def render_for_llm(self, output):
        if not output.success:
            return super().render_for_llm(output)
        data = output.data
        if "listing" in data:
            return data["listing"]
        if not data["results"]:
            return ('No tools matched the query. Use an exact name from the deferred tool catalog, '
                    'browse with "list:all", or retry with keywords for one specific action.')
        # Matching schemas are already sent as native tool declarations on the next turn.
        matches = "\n".join(f"- {item['name']}: {item['description']}" for item in data["results"])
        return f'{data["count"]} tool(s) matched "{data["query"]}". Use their schemas from the tool list.\n\n{matches}'


class DeferredToolCatalog:
    """Expose the granted names without loading any schemas."""

    def __init__(self, names):
        self.names = sorted(names)
        self.groups: dict[str, list[str]] = {}
        for name in self.names:
            prefix = MCP_PREFIX.match(name)
            group = "other" if prefix is None else prefix[0].rstrip("_")
            self.groups.setdefault(group, []).append(name)

    def render(self):
        if not self.names:
            return ""
        lines = [
            f"Deferred tool catalog ({len(self.names)} granted tools). These names are metadata; "
            'load schemas with tool_search on demand. Use "list:all" to browse all names by page.',
        ]
        groups = [(f"{group} ({len(names)}): " + ", ".join(names),
                   f'{group} ({len(names)}); browse with "list:{group}".')
                  for group, names in self.groups.items()]
        # Reserve space for counts first so a long group does not hide smaller groups.
        remaining = CATALOG_CHAR_LIMIT - len(lines[0])
        summaries = sum(len(summary) + 1 for _, summary in groups)
        for full, summary in groups:
            summaries -= len(summary) + 1
            line = full if summaries + len(full) + 1 <= remaining else summary
            remaining -= len(line) + 1
            if remaining < 0:
                # The total in the header and list:all also cover any unnamed groups.
                break
            lines.append(line)
        return "\n".join(lines)

    def page(self, group, page):
        names = self.names if group == "all" else self.groups.get(group, ())
        if not names or (page and (not page.isascii() or not page.isdecimal() or len(page) > 6)):
            return 'Unknown catalog group or page. Use "list:all" to find exact tool names.'
        number = int(page or "1")
        start = (number - 1) * CATALOG_PAGE_SIZE
        if not 0 <= start < len(names):
            return 'Catalog page out of range. Use "list:all" to start at the first page.'
        end = min(start + CATALOG_PAGE_SIZE, len(names))
        lines = [f"Deferred tools {start + 1}–{end} of {len(names)}.",
                 *names[start:end],
                 'Use tool_search with a full name or "select:name_a,name_b" to load schemas.']
        if end < len(names):
            lines.append(f'Next page: "list:{group}:{number + 1}".')
        return "\n".join(lines)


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
        self.catalog = DeferredToolCatalog(self.deferred_names)
        self.denied_names = frozenset(denied_names)
        self.hosted = catalog is not None
        self.searchable = self.definitions
        self.index = BM25ToolIndex.build(definitions)
        self.catalog_names = {tool["name"] for tool in tools if catalog and "schemaDigest" in tool}
        self.host = host
        self.schemas = {}
        self.run_id = run_id
        self.checkpoint = checkpoint
        self.discovered: dict[str, None] = {}
        self.discovery_lock = Lock()

    def init(self, agent):
        tool = HostToolSearchTool(self)
        tool.card.description = (
            "Load granted tools by exact name or focused English action keywords. Use "
            'select:name_a,name_b for multiple exact names. Use "list:all" or "list:<group>" '
            'to browse names without loading schemas. Follow a returned "list:<group>:<page>" '
            "for more names. Call a loaded tool by its original name on the next turn."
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
        note = DISCOVERY_GUIDANCE
        if "computer_shell" in self.names:
            note += " For commands that need the Bot computer's persistent task files, search for desktop shell."
        catalog = self.catalog.render()
        if catalog:
            note += "\n\n" + catalog
        self.builder.add_section(PromptSection(name=DISCOVERY_RAIL, content={"en": note, "cn": note}))

    def uninit(self, agent):
        if agent.ability_manager.get(SEARCH) is self.card:
            agent.ability_manager.remove_ability(SEARCH)
            self.builder.remove_section(DISCOVERY_RAIL)

    async def load_schemas(self, names):
        requested = sorted(self.catalog_names.intersection(names) - self.schemas.keys())
        for start in range(0, len(requested), 5):
            batch = requested[start:start + 5]
            definitions = await self.host.call("toolSchemas", names=batch)
            self.schemas.update((tool["name"], tool["parameters"]) for tool in definitions if tool["name"] in batch)

    async def search(self, query, limit, _session):
        query = query[:500].strip()
        limit = min(limit, 5)
        if query.startswith("select:"):
            names = dict.fromkeys(name.strip() for name in query.removeprefix("select:").split(","))
            results = [self.searchable[name] for name in names if name in self.searchable][:limit]
        elif query in self.searchable:
            results = [self.searchable[query]]
        else:
            results = self.index.search(query, limit=limit)
        await self.load_schemas(item.name for item in results)
        results = [item for item in results if item.name not in self.catalog_names or item.name in self.schemas]
        # Parallel searches must append names in the same order in memory and on disk.
        async with self.discovery_lock:
            for item in results:
                if item.name not in self.deferred_names or item.name in self.discovered:
                    continue
                if self.checkpoint:
                    window, prefix, _ = self.checkpoint
                    entry = self.run_id
                    if item.name in self.catalog_names:
                        entry = json.dumps({"run_id": self.run_id, "parameters": self.schemas[item.name]},
                                           ensure_ascii=False, separators=(",", ":"))
                    await window.set(prefix + item.name, entry)
                self.discovered[item.name] = None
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
                for key, entry in matches.items():
                    name = key[len(prefix):]
                    if name not in self.deferred_names:
                        continue
                    if entry == self.run_id:
                        self.discovered[name] = None
                    elif name in self.catalog_names and isinstance(entry, str) and entry.startswith("{"):
                        record = json.loads(entry)
                        if record.get("run_id") == self.run_id and isinstance(record.get("parameters"), dict):
                            # Preserve the model's prior declaration. The host still authorizes each call.
                            self.schemas[name] = record["parameters"]
                            self.discovered[name] = None
                self.checkpoint = window, prefix, False
        await self.load_schemas(self.discovered)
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
            deferred = {tool.name: tool for tool in ctx.inputs.tools if tool.name in self.deferred_names}
            # Keep the existing schema prefix intact as tools are discovered.
            visible = [tool for tool in ctx.inputs.tools if tool.name not in self.deferred_names]
            for name in self.discovered:
                if name in deferred and (name not in self.catalog_names or name in self.schemas):
                    tool = deferred[name]
                    visible.append(tool.model_copy(update={"parameters": self.schemas[name]}) if name in self.schemas else tool)
            ctx.inputs.tools = visible
