"""Bridge the host's durable run updates into the Agent Core steering queue."""

import asyncio

from openjiuwen.core.foundation.llm import (
    OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA,
    AssistantMessage,
    ToolMessage,
)
from openjiuwen.harness.persistent_agent.execution.session_state import window_messages
from openjiuwen.harness.rails.base import DeepAgentRail


RUN_STEERING = "hyperbot_run_steering"
SUPERSEDED = "hyperbot_tool_plan_superseded"


class HostSteeringRail(DeepAgentRail):
    priority = 300

    def __init__(self, host):
        super().__init__()
        self.host = host
        self.instructions = {}
        self.queued = set()
        self.offered = set()

    @staticmethod
    def marker(instruction_id):
        return f"Run update [{instruction_id}]"

    @classmethod
    def contains(cls, messages, instruction_id):
        marker = cls.marker(instruction_id)
        return any(
            message.role == "user"
            and message.metadata.get(OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA) == "steering"
            and isinstance(message.content, str)
            and marker in message.content
            for message in messages
        )

    async def pull(self, ctx, checkpoint=()):
        entries = await self.host.call("steeringPull")
        self.instructions = {entry["id"]: entry for entry in entries}
        for entry in entries:
            instruction_id = entry["id"]
            if instruction_id not in self.queued:
                self.queued.add(instruction_id)
                if not self.contains(checkpoint, instruction_id):
                    ctx.push_steering(f"{self.marker(instruction_id)} from the task owner:\n{entry['text']}")

    async def before_invoke(self, ctx):
        ctx.bind_steering_queue(asyncio.Queue())
        await self.pull(ctx, window_messages(ctx.session))

    async def before_model_call(self, ctx):
        ctx.extra.pop(SUPERSEDED, None)
        candidates = [entry["id"] for entry in self.instructions.values()
                      if not entry["received"] and entry["id"] not in self.offered
                      and self.contains(ctx.inputs.messages, entry["id"])]
        if candidates:
            await self.host.call("steeringOffer", ids=candidates)
            self.offered.update(candidates)

    async def after_model_call(self, ctx):
        if ctx.exception is not None or not isinstance(ctx.inputs.response, AssistantMessage):
            return
        # Inspect the exact provider window. Compaction or a failed model call must not
        # acknowledge an update the provider did not consume.
        seen = [entry["id"] for entry in self.instructions.values()
                if not entry["received"] and self.contains(ctx.inputs.messages, entry["id"])]
        if seen:
            await self.host.call("steeringAck", ids=seen)
        if not ctx.extra.get("_finalizing_max_iterations"):
            await self.pull(ctx)
            if ctx.has_pending_steering():
                ctx.extra[SUPERSEDED] = True

    async def before_tool_call(self, ctx):
        # If the just-completed model call missed an update, let the next
        # iteration consider it before requesting any new tool or approval.
        if ctx.extra.get(SUPERSEDED):
            message = "A newer user instruction arrived. Reconsider this tool call after reading it."
            ctx.extra["_skip_tool"] = True
            ctx.inputs.tool_result = {"error": message}
            ctx.inputs.tool_msg = ToolMessage(content=message, tool_call_id=ctx.inputs.tool_call.id)


def build_host_steering(_params, context):
    return HostSteeringRail(context.extras[RUN_STEERING])
