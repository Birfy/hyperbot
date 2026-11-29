"""Adapter for Agent Core's native conversation compaction processor."""

from openjiuwen.core.context_engine import ContextEngine
from openjiuwen.core.context_engine.processor.compressor.full_compact_processor import FullCompactProcessorConfig
from openjiuwen.core.foundation.llm import AssistantMessage, ModelClientConfig, ModelRequestConfig, UserMessage
from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard


PROCESSOR = "FullCompactProcessor"


async def compact_history(request, model_name: str, api_base: str, api_key: str) -> str:
    processor = FullCompactProcessorConfig(
        messages_to_keep=0,
        session_memory_enabled=False,
        compression_call_max_tokens=24_000,
        model=ModelRequestConfig(model_name=model_name, max_tokens=max(2048, request.budget)),
        model_client=ModelClientConfig(client_id="hyperbot-context-compaction", client_provider="OpenAI",
                                       api_key=api_key, api_base=api_base, verify_ssl=True),
    )
    messages = [
        (UserMessage if entry.role == "user" else AssistantMessage)(content=entry.text)
        for entry in request.messages
    ]
    engine = ContextEngine()
    session = create_agent_session(session_id=request.runId, card=AgentCard(id=request.runId, name="Context compaction"),
                                   checkpointer=NoopCheckpointer())
    await engine.create_context(session=session, processors=[(PROCESSOR, processor)], history_messages=messages)
    result = await engine.compress_context(session=session, processor_types=[PROCESSOR], return_state=True,
                                           compression_trigger="history_budget")
    if not isinstance(result, dict) or result.get("result") != "compressed":
        raise ValueError("Agent Core did not compact the authorized history")
    summary = result.get("compact_summary")
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError("Agent Core returned no history summary")
    return summary[:16_000]
