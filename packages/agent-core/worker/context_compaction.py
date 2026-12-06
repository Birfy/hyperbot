"""Adapter for Agent Core's native conversation compaction processor."""

from openjiuwen.core.context_engine import ContextEngine
from openjiuwen.core.context_engine.processor.compressor.full_compact_processor import FullCompactProcessor, FullCompactProcessorConfig
from openjiuwen.core.foundation.llm import AssistantMessage, ModelClientConfig, UserMessage
from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard

from model_budget import HelperBudgetDenied, helper_model
from reply_pacing import fast_model_config


PROCESSOR = "FullCompactProcessor"


async def compact_history(request, model_name: str, api_base: str, api_key: str, *, custom_headers=None) -> str:
    connection = request.usageHost.modelConnection if request.usageHost else None
    client_config = ModelClientConfig(client_id="hyperbot-context-compaction", client_provider="OpenAI",
                                      api_key=connection.apiKey if connection else api_key,
                                      api_base=connection.baseUrl if connection else api_base, verify_ssl=True,
                                      custom_headers=custom_headers)
    request_config = fast_model_config(model_name, max_tokens=max(2048, request.budget))
    processor = FullCompactProcessor(FullCompactProcessorConfig(
        messages_to_keep=0, session_memory_enabled=False, compression_call_max_tokens=24_000,
    ))
    messages = [
        (UserMessage if entry.role == "user" else AssistantMessage)(content=entry.text)
        for entry in request.messages
    ]
    engine = ContextEngine()
    session = create_agent_session(session_id=request.runId, card=AgentCard(id=request.runId, name="Context compaction"),
                                   checkpointer=NoopCheckpointer())
    context = await engine.create_context(session=session, history_messages=messages)
    async with helper_model(client_config, request_config, request.usageHost) as model:
        processor.rebind_model(model=model)
        context.attach_processors([processor])
        result = await engine.compress_context(session=session, processor_types=[PROCESSOR], return_state=True,
                                               compression_trigger="history_budget")
        if getattr(model, "denied", False):
            raise HelperBudgetDenied()
    if getattr(model, "failed", False):
        raise ValueError("Agent Core history summary model call failed")
    if not isinstance(result, dict) or result.get("result") != "compressed":
        raise ValueError("Agent Core did not compact the authorized history")
    summary = result.get("compact_summary")
    if not isinstance(summary, str) or not summary.strip():
        raise ValueError("Agent Core returned no history summary")
    return summary[:16_000]
