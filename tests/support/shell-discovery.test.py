"""The Computer shell is discoverable independently of the size of the app catalog."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages/agent-core/worker"))
from worker_protocol import ToolDefinition
from tool_discovery import HostToolDiscoveryRail, discovery_params


class ShellDiscovery(unittest.IsolatedAsyncioTestCase):
    def params(self, names, denied=(), modes=None):
        tools = [ToolDefinition(name=name, description=name.replace("_", " "), effect="read", version="1",
                                discovery=(modes or {}).get(name, "auto"),
                                parameters={"type": "object", "properties": {}}) for name in names]
        return discovery_params(SimpleNamespace(runId="test", tools=tools, runHooks=SimpleNamespace(deniedTools=denied)))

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


if __name__ == "__main__":
    unittest.main()
