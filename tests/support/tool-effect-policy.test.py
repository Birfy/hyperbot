"""Unit coverage for Hyperbot PA-11 read-only retention and pressure relief."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2] / "packages" / "agent-core" / "worker"
sys.path.insert(0, str(ROOT))

from openjiuwen.core.foundation.llm import AssistantMessage, ToolCall, ToolMessage  # noqa: E402
from openjiuwen.harness.persistent_agent.tools import effect_policy  # noqa: E402

import tool_effect_policy  # noqa: E402
import tool_result_pressure  # noqa: E402


class ToolEffectPolicyTests(unittest.TestCase):
    def setUp(self):
        tool_effect_policy.clear_registered_read_only_tool_names()
        tool_effect_policy.ensure_patched()

    def tearDown(self):
        tool_effect_policy.clear_registered_read_only_tool_names()

    def test_builtin_allowlist_still_read_only(self):
        self.assertTrue(effect_policy.is_read_only_tool_name("read_file"))
        self.assertTrue(tool_effect_policy.is_hyperbot_read_only_tool_name("read_file"))

    def test_host_paging_helper_is_always_read_only(self):
        self.assertTrue(tool_effect_policy.is_hyperbot_read_only_tool_name("read_tool_result"))
        self.assertTrue(tool_effect_policy.is_hyperbot_read_only_tool_name("tool_search"))

    def test_request_effect_read_tools_become_optional_at_rollover(self):
        request = SimpleNamespace(
            tools=[
                SimpleNamespace(name="europe_pmc_search", effect="read"),
                SimpleNamespace(name="write_notes", effect="write"),
            ],
            toolCatalog=SimpleNamespace(entries=[
                SimpleNamespace(name="pubmed_fetch", effect="read"),
                SimpleNamespace(name="submit_claim", effect="write"),
            ]),
        )
        tool_effect_policy.configure_read_only_tools_from_request(request)
        self.assertTrue(tool_effect_policy.is_hyperbot_read_only_tool_name("europe_pmc_search"))
        self.assertTrue(tool_effect_policy.is_hyperbot_read_only_tool_name("pubmed_fetch"))
        self.assertFalse(tool_effect_policy.is_hyperbot_read_only_tool_name("write_notes"))
        self.assertFalse(tool_effect_policy.is_hyperbot_read_only_tool_name("submit_claim"))
        from openjiuwen.harness.persistent_agent.execution import window_management
        self.assertTrue(window_management.is_read_only_tool_name("europe_pmc_search"))
        self.assertFalse(window_management.is_read_only_tool_name("write_notes"))

    def test_message_groups_drop_host_read_tools_from_protected_set(self):
        tool_effect_policy.register_read_only_tool_names(["europe_pmc_search"])
        from openjiuwen.harness.persistent_agent.execution.window_management import _message_groups

        call = ToolCall(id="call_search", type="function", name="europe_pmc_search", arguments="{}")
        messages = [
            AssistantMessage(content="", tool_calls=[call]),
            ToolMessage(content="x" * 8_000, tool_call_id="call_search"),
        ]
        groups = _message_groups(messages, 0, len(messages))
        self.assertEqual(len(groups), 1)
        self.assertFalse(groups[0].protected)
        self.assertFalse(groups[0].completed_write)

    def test_write_tools_without_receipts_remain_protected(self):
        from openjiuwen.harness.persistent_agent.execution.window_management import _message_groups

        call = ToolCall(id="call_write", type="function", name="bash", arguments='{"command":"echo hi"}')
        messages = [
            AssistantMessage(content="", tool_calls=[call]),
            ToolMessage(content="hi", tool_call_id="call_write"),
        ]
        groups = _message_groups(messages, 0, len(messages))
        self.assertTrue(groups[0].protected)


class ToolResultPressureTests(unittest.TestCase):
    def setUp(self):
        tool_effect_policy.clear_registered_read_only_tool_names()
        tool_effect_policy.register_read_only_tool_names(["europe_pmc_search", "list_artifacts", "execution_logs"])
        tool_effect_policy.ensure_patched()

    def tearDown(self):
        tool_effect_policy.clear_registered_read_only_tool_names()

    def test_stub_large_paged_read_results(self):
        payload = json.dumps({
            "status": "partial",
            "result_id": "11111111-1111-1111-1111-111111111111",
            "text": "abstract " * 800,
            "next_offset": 3000,
        })
        call = ToolCall(id="call_page", type="function", name="read_tool_result", arguments="{}")
        messages = [
            AssistantMessage(content="", tool_calls=[call]),
            ToolMessage(content=payload, tool_call_id="call_page"),
        ]
        stubbed = tool_result_pressure.stub_large_read_only_tool_messages(messages)
        self.assertEqual(stubbed, 1)
        body = json.loads(messages[1].content)
        self.assertEqual(body["status"], "offloaded")
        self.assertEqual(body["result_id"], "11111111-1111-1111-1111-111111111111")
        self.assertIn("Hyperbot tool result middle pruned", body["preview"])

    def test_leave_small_and_write_results_alone(self):
        read_call = ToolCall(id="call_small", type="function", name="europe_pmc_search", arguments="{}")
        write_call = ToolCall(id="call_write", type="function", name="bash", arguments="{}")
        messages = [
            AssistantMessage(content="", tool_calls=[read_call]),
            ToolMessage(content="short", tool_call_id="call_small"),
            AssistantMessage(content="", tool_calls=[write_call]),
            ToolMessage(content="x" * 8_000, tool_call_id="call_write"),
        ]
        stubbed = tool_result_pressure.stub_large_read_only_tool_messages(messages)
        self.assertEqual(stubbed, 0)
        self.assertEqual(messages[1].content, "short")
        self.assertEqual(len(messages[3].content), 8_000)

    def test_newest_first_can_spare_earlier_cached_results(self):
        early = ToolCall(id="call_early", type="function", name="europe_pmc_search", arguments="{}")
        late = ToolCall(id="call_late", type="function", name="list_artifacts", arguments="{}")
        early_body = "early-prefix-stable " + ("E" * 4_000)
        late_body = "late-overflow " + ("L" * 4_000) + " EXIT_CODE=1"
        messages = [
            AssistantMessage(content="", tool_calls=[early]),
            ToolMessage(content=early_body, tool_call_id="call_early"),
            AssistantMessage(content="", tool_calls=[late]),
            ToolMessage(content=late_body, tool_call_id="call_late"),
        ]
        stubbed = tool_result_pressure.stub_large_read_only_tool_messages(
            messages, newest_first=True, max_stubs=1,
        )
        self.assertEqual(stubbed, 1)
        self.assertEqual(messages[1].content, early_body)
        self.assertIn("Hyperbot tool result middle pruned", messages[3].content)
        self.assertTrue(messages[3].content.startswith("late-overflow "))
        self.assertIn("EXIT_CODE=1", messages[3].content)
        self.assertIn("[Hyperbot offloaded the remainder", messages[3].content)

    def test_head_tail_preview_keeps_footer(self):
        body = ("HEAD-" + ("x" * 5_000) + "-TAIL-FOOTER")
        preview = tool_result_pressure._head_tail_preview(body)
        self.assertTrue(preview.startswith("HEAD-"))
        self.assertIn("Hyperbot tool result middle pruned", preview)
        self.assertTrue(preview.endswith("-TAIL-FOOTER") or preview.endswith("TAIL-FOOTER"))
        self.assertLess(len(preview), len(body))

    def test_relieve_order_prefers_large_recent_before_small_early(self):
        targets = [
            (1, "europe_pmc_search", 3_000),
            (3, "list_artifacts", 9_000),
            (5, "execution_logs", 4_000),
        ]
        ordered = tool_result_pressure._relieve_order(targets)
        # Newest large-ish results should come before the early small one.
        self.assertEqual(ordered[0][0], 3)
        self.assertEqual({item[0] for item in ordered}, {1, 3, 5})

    def test_already_offloaded_results_are_left_alone(self):
        call = ToolCall(id="call_done", type="function", name="europe_pmc_search", arguments="{}")
        body = json.dumps({
            "status": "offloaded",
            "tool": "europe_pmc_search",
            "result_id": "22222222-2222-2222-2222-222222222222",
            "preview": "x" * 3_000,
            "note": "already stubbed",
        })
        messages = [
            AssistantMessage(content="", tool_calls=[call]),
            ToolMessage(content=body, tool_call_id="call_done"),
        ]
        stubbed = tool_result_pressure.stub_large_read_only_tool_messages(messages)
        self.assertEqual(stubbed, 0)
        self.assertEqual(messages[1].content, body)

    def test_agent_core_persisted_marker_is_treated_as_offloaded(self):
        call = ToolCall(id="call_ac", type="function", name="europe_pmc_search", arguments="{}")
        body = "<persisted-output>\n" + ("y" * 3_000) + "\n</persisted-output>"
        messages = [
            AssistantMessage(content="", tool_calls=[call]),
            ToolMessage(content=body, tool_call_id="call_ac"),
        ]
        stubbed = tool_result_pressure.stub_large_read_only_tool_messages(messages)
        self.assertEqual(stubbed, 0)


if __name__ == "__main__":
    unittest.main()
