"""Agent Core Rail for a host-selected, declarative run policy."""

from openjiuwen.core.foundation.llm import ToolMessage
from openjiuwen.core.single_agent.prompts.builder import PromptSection
from openjiuwen.core.single_agent.rail.base import AgentCallbackContext
from openjiuwen.harness.rails.base import DeepAgentRail

from worker_protocol import RunHooks


RUN_HOOK = "hyperbot_run_hooks"
SECTION = "hyperbot_run_guidance"


class RunHooksRail(DeepAgentRail):
    priority = 200

    def __init__(self, policy: RunHooks):
        super().__init__()
        self.policy = policy
        self.denied_tools = frozenset(policy.deniedTools)
        self.system_prompt_builder = None

    def init(self, agent):
        self.system_prompt_builder = getattr(agent, "system_prompt_builder", None) or getattr(agent, "prompt_builder", None)

    async def before_model_call(self, ctx: AgentCallbackContext) -> None:
        if self.policy.guidance:
            guidance = "\n".join(self.policy.guidance)
            self.system_prompt_builder.add_section(PromptSection(name=SECTION, content={"en": guidance, "cn": guidance}))
        if self.denied_tools and ctx.inputs.tools:
            ctx.inputs.tools = [tool for tool in ctx.inputs.tools if tool.name not in self.denied_tools] or None

    async def before_tool_call(self, ctx: AgentCallbackContext) -> None:
        if ctx.inputs.tool_name not in self.denied_tools:
            return
        message = "This tool is unavailable under the current run policy."
        ctx.extra["_skip_tool"] = True
        ctx.inputs.tool_result = {"error": message}
        ctx.inputs.tool_msg = ToolMessage(content=message, tool_call_id=ctx.inputs.tool_call.id)


def build_run_hooks(params, _context):
    return RunHooksRail(RunHooks.model_validate(params))
