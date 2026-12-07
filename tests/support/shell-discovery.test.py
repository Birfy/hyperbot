"""The Computer shell is discoverable independently of the size of the app catalog."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from openjiuwen.harness.tools.tool_discovery.bm25 import ToolInfo
from pydantic import BaseModel

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages/agent-core/worker"))
from worker_protocol import ToolCatalogEntry, ToolDefinition
from tool_discovery import HostToolDiscoveryRail, discovery_params


class ShellDiscovery(unittest.IsolatedAsyncioTestCase):
    def params(self, names, denied=(), modes=None, catalog=None):
        tools = [ToolDefinition(name=name, description=name.replace("_", " "), effect="read", version="1",
                                discovery=(modes or {}).get(name, "auto"),
                                parameters={"type": "object", "properties": {}}) for name in names]
        return discovery_params(SimpleNamespace(runId="test", tools=tools, runHooks=SimpleNamespace(deniedTools=denied),
                                                toolCatalog=catalog))

    async def test_only_shell_is_deferred_in_small_catalog(self):
        names = ["sandbox_python", "sandbox_bash", "GMAIL_READ", "computer_shell"]
        rail = HostToolDiscoveryRail(**self.params(names))
        self.assertEqual(rail.names, {"computer_shell"})
        state = {}
        session = SimpleNamespace(get_state=state.get, update_state=state.update)
        rail.builder = SimpleNamespace(add_section=lambda _: None)

        def model_context():
            return SimpleNamespace(session=session, inputs=SimpleNamespace(tools=[SimpleNamespace(name=n) for n in names]))

        first = model_context()
        await rail.before_model_call(first)
        self.assertEqual([tool.name for tool in first.inputs.tools], names[:-1])
        hits = await rail.search("computer shell", 1, session)
        self.assertEqual([tool["name"] for tool in hits], ["computer_shell"])
        after = model_context()
        await rail.before_model_call(after)
        self.assertEqual([tool.name for tool in after.inputs.tools], names)

    def test_explicit_mode_overrides_default_policy(self):
        names = ["computer_shell", "lookup_report", "denied_report"]
        params = self.params(names, ["denied_report"], {names[0]: "eager", names[1]: "deferred", names[2]: "deferred"})
        self.assertEqual([tool["name"] for tool in params["tools"]], ["lookup_report"])

    def test_denied_tools_do_not_enter_index(self):
        self.assertIsNone(self.params(["computer_shell", "sandbox_python"], ["computer_shell"]))
        apps = [f"APP_READ_{i}" for i in range(10)]
        rail = HostToolDiscoveryRail(**self.params([*apps, "computer_shell"], ["computer_shell", apps[0]]))
        self.assertEqual(rail.names, set(apps[1:]))

    async def test_host_can_search_the_full_catalog_and_granted_native_tools(self):
        submitted = [f"host_tool_{i}" for i in range(60)]
        native = ["read_tool_result", "web_search", "fetch_webpage"]
        intrinsic = ["search_session_history", "tool_search"]
        catalog = SimpleNamespace(id="tools", version="1", entries=[
            ToolCatalogEntry(name=name, description=name, version="1", effect="read", schemaDigest="a" * 64)
            for name in submitted
        ])
        schema = {"type": "object", "properties": {"query": {"type": "string"}}}

        async def load(action, *, names):
            self.assertEqual(action, "toolSchemas")
            self.assertTrue(set(names) <= set(submitted))
            return [{"name": name, "parameters": schema} for name in names]

        rail = HostToolDiscoveryRail(**self.params(native, [submitted[0]], catalog=catalog),
                                     host=SimpleNamespace(call=load))
        state = {}
        session = SimpleNamespace(get_state=state.get, update_state=state.update)
        rail.builder = SimpleNamespace(add_section=lambda _: None)

        class HistoryQuery(BaseModel):
            query: str

        def model_context():
            return SimpleNamespace(session=session, inputs=SimpleNamespace(tools=[
                ToolInfo(name=name, description=name, parameters=HistoryQuery if name == "search_session_history" else {"type": "object"})
                for name in [*native, *intrinsic, *submitted[1:]]
            ]))

        first = model_context()
        await rail.before_model_call(first)
        self.assertEqual([tool.name for tool in first.inputs.tools], ["read_tool_result", *intrinsic])
        for name in [*native, *intrinsic, *submitted[1:]]:
            hits = await rail.search(f"select:{name}", 1, session)
            self.assertEqual([tool["name"] for tool in hits], [name])
        self.assertEqual(await rail.search(f"select:{submitted[0]}", 1, session), [])
        later = model_context()
        await rail.before_model_call(later)
        self.assertEqual({tool.name for tool in later.inputs.tools}, set(native + intrinsic + submitted[1:]))
        self.assertEqual(later.inputs.tools[-1].parameters, schema)



    async def test_eager_attachment_reader_stays_visible_with_hosted_catalog(self):
        native = ["read_hyperbot_artifact", "web_search", "fetch_webpage", "read_tool_result"]
        catalog = SimpleNamespace(id="tools", version="1", entries=[
            ToolCatalogEntry(name="host_report", description="Host report", version="1", effect="read",
                             schemaDigest="b" * 64)
        ])
        params = self.params(native, modes={"read_hyperbot_artifact": "eager"}, catalog=catalog)
        rail = HostToolDiscoveryRail(**params)
        state = {}
        session = SimpleNamespace(get_state=state.get, update_state=state.update)
        rail.builder = SimpleNamespace(add_section=lambda _: None)
        first = SimpleNamespace(session=session, inputs=SimpleNamespace(tools=[
            ToolInfo(name=name, description=name, parameters={"type": "object"}) for name in native
        ]))
        await rail.before_model_call(first)
        self.assertEqual([tool.name for tool in first.inputs.tools],
                         ["read_hyperbot_artifact", "read_tool_result"])

if __name__ == "__main__":
    unittest.main()
