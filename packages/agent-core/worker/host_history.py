"""Import hosted conversation turns into the PersistentAgent context window."""

from collections import deque
import logging

from openjiuwen.core.foundation.llm import AssistantMessage, SystemMessage, UserMessage
from openjiuwen.harness.persistent_agent.execution.capacity import count_request
from openjiuwen.harness.persistent_agent.execution.session_state import CONTEXT_ID, CONTEXT_STATE_KEY
from openjiuwen.harness.rails.base import DeepAgentRail

from worker_protocol import CompactContextRequest, ModelBudgetGrant


HOST_HISTORY = "hyperbot_host_history"
logger = logging.getLogger(__name__)


class HostHistoryRail(DeepAgentRail):
    def __init__(self, context):
        super().__init__()
        self.session = context.session
        self.request, self.spec, self.query, self.grant, self.resumed = context.extras[HOST_HISTORY]
        self.imported = False

    async def before_invoke(self, _ctx):
        if self.resumed or self.imported or not self.request.hostHistory:
            return
        self.imported = True
        contexts = self.session.get_state(CONTEXT_STATE_KEY) or {}
        window = contexts.get(CONTEXT_ID) or {}
        messages = await self.prepare_history(list(window.get("messages") or []))
        self.session.update_state({CONTEXT_STATE_KEY: {CONTEXT_ID: {
            **window, "messages": [*messages, *(window.get("messages") or [])],
        }}})

    async def prepare_history(self, window):
        from context_compaction import compact_history

        turns = [(UserMessage(content=turn.input), AssistantMessage(content=turn.output))
                 for turn in self.request.hostHistory]
        prefix = [message for turn in turns for message in turn]
        fixed = [SystemMessage(content=self.spec.system_prompt), *window, UserMessage(content=self.query)]
        tools = [{"type": "function", "function": {"name": tool.name, "description": tool.description,
                  "parameters": tool.parameters}} for tool in self.request.tools]
        threshold = self.request.nativeWindowTokens * 4 // 5
        if count_request(None, [*prefix, *fixed], tools) <= threshold:
            return prefix

        # Leave room for live research while retaining a recent suffix and a
        # model-generated digest of older turns in the same native window.
        free = max(0, threshold - count_request(None, fixed, tools))
        summary_budget = min(3_000, free // 3)
        recent = deque()
        while turns:
            candidate = [*turns[-1], *recent]
            if count_request(None, [*candidate, *fixed], tools) > threshold - summary_budget:
                break
            recent.extendleft(reversed(turns.pop()))
        if turns and summary_budget >= 80:
            model = self.spec.model
            grant = ModelBudgetGrant(url=self.grant.url, token=self.grant.token, modelConnection=self.grant.modelConnection)
            compact = CompactContextRequest(protocol=1, runId=self.request.runId, budget=summary_budget,
                messages=[{"role": message.role, "text": message.content} for turn in turns for message in turn],
                usageHost=grant)
            try:
                # The gateway forwards this as an auxiliary call, so the digest
                # never appears as the task's streamed answer.
                headers = {"x-hyperbot-model-purpose": "context-compaction"} if self.grant.modelConnection else None
                summary = await compact_history(compact, model.model_request_config.model_name,
                    model.model_client_config.api_base, model.model_client_config.api_key, custom_headers=headers)
                digest = AssistantMessage(content="Earlier conversation summary (historical context):\n" + summary)
                if count_request(None, [digest, *recent, *fixed], tools) <= threshold:
                    return [digest, *recent]
            except Exception as error:
                logger.warning("Hosted conversation compaction failed (%s); keeping complete recent turns",
                               type(error).__name__)
        return list(recent)
