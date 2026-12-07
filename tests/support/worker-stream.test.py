"""Regression tests for step lifetime and provider stream idleness."""

import asyncio
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "agent-core" / "worker"))
import worker
from openjiuwen.core.foundation.llm import Model, ModelClientConfig, ModelRequestConfig
from openjiuwen.core.foundation.llm.schema.message_chunk import AssistantMessageChunk


class WorkerStreamTests(unittest.IsolatedAsyncioTestCase):
    def test_deepseek_defaults_and_credential_scope(self):
        self.assertEqual(worker.model_settings({"DEEPSEEK_API_KEY": "official"}),
                         ("deepseek-flash", "https://api.deepseek.com", "official", True))
        custom = {"HYPERBOT_MODEL": "fixture", "HYPERBOT_MODEL_URL": "http://127.0.0.1:42/v1",
                  "DEEPSEEK_API_KEY": "official"}
        with self.assertRaisesRegex(SystemExit, "HYPERBOT_MODEL_KEY"):
            worker.model_settings(custom)
        self.assertEqual(worker.model_settings({**custom, "HYPERBOT_MODEL_KEY": "fixture"})[2], "fixture")
        runtime = worker.JiuwenRuntime("deepseek-flash", "https://api.deepseek.com", "official")
        self.assertEqual(runtime.selected_name(worker.ModelSelection(id="deepseek-v4.1-flash-1017", acceptsImages=True)),
                         "deepseek-flash")

    async def test_step_outlives_previous_deadline_and_emits_only_negotiated_heartbeats(self):
        started, finish = asyncio.Event(), asyncio.Event()

        async def handler(request, output, control):
            started.set()
            await finish.wait()
            output.append("answer")
            return {"output": "answer"}

        runtime = worker.JiuwenRuntime("fixture", "", "")
        request = worker.RunRequest(protocol=1, runId="fixture")
        receipt = await runtime.begin_step(request, handler, "step", b"body", True)
        self.assertIs(await runtime.execution_receipt("fixture", "step"), receipt)
        self.assertIsNone(await runtime.execution_receipt("other-run", "step"))
        self.assertIsNone(await runtime.execution_receipt("fixture", "missing"))
        await started.wait()
        reader = asyncio.create_task(receipt.read(0))
        loop = asyncio.get_running_loop()
        clock = loop.time
        self.addCleanup(loop.set_debug, loop.get_debug())
        loop.set_debug(False)  # Advancing the test clock would otherwise log a slow callback.
        with patch.object(loop, "time", lambda: clock() + 120), patch.object(worker, "STREAM_HEARTBEAT_SECONDS", .02):
            self.assertEqual(await receipt.read(0, heartbeat=True), (0, None, "", False))
            self.assertFalse(reader.done())
            finish.set()
            self.assertEqual(await receipt.result(), {"output": "answer"})
            self.assertEqual((await reader)[2], "answer")
            recovered = await runtime.execution_receipt("fixture", "step")
            self.assertEqual(await recovered.result(), {"output": "answer"})

    async def test_native_model_idle_timeout_after_reasoning_even_with_empty_frames(self):
        config = ModelClientConfig(client_id="stream-idle-fixture", client_provider="OpenAI",
                                   api_base="http://127.0.0.1:1/v1", api_key="fixture",
                                   stream_first_chunk_timeout=1, stream_idle_timeout=.1)
        model = Model(config, ModelRequestConfig(model_name="fixture"))

        async def stalled(**kwargs):
            yield AssistantMessageChunk(content="", reasoning_content="progress")
            while True:
                await asyncio.sleep(.02)
                yield AssistantMessageChunk(content="")

        with patch.object(model._client, "stream", stalled), self.assertRaisesRegex(Exception, "stage=idle_token"):
            async with asyncio.timeout(2):
                async for _ in model.stream(messages="fixture"):
                    pass

    async def test_native_model_idle_timeout_disabled_allows_empty_frames(self):
        config = ModelClientConfig(client_id="stream-idle-off-fixture", client_provider="OpenAI",
                                   api_base="http://127.0.0.1:1/v1", api_key="fixture",
                                   stream_first_chunk_timeout=1, stream_idle_timeout=None)
        model = Model(config, ModelRequestConfig(model_name="fixture"))
        chunks = {"n": 0}

        async def heartbeat(**kwargs):
            yield AssistantMessageChunk(content="", reasoning_content="progress")
            while chunks["n"] < 8:
                await asyncio.sleep(.02)
                chunks["n"] += 1
                yield AssistantMessageChunk(content="")

        with patch.object(model._client, "stream", heartbeat):
            async with asyncio.timeout(2):
                async for _ in model.stream(messages="fixture"):
                    pass
        self.assertGreaterEqual(chunks["n"], 8)


if __name__ == "__main__":
    unittest.main()
