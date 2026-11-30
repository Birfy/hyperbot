"""Replay the immediately preceding exchange for a context-dependent private reply."""

import json
import re

from openjiuwen.core.foundation.llm import AssistantMessage, UserMessage
from openjiuwen.core.single_agent.prompts.builder import PromptSection
from openjiuwen.harness.rails.base import DeepAgentRail


FOLLOWUP_RAIL = "hyperbot_conversation_followup"
_REPLIES = re.compile(
    r"(?:好(?:的|啊|呀|吧|了)?|行(?:啊|吧)?|可以(?:啊|的)?|嗯+|对(?:的)?|是的|没问题|"
    r"同意|确认|不了|不用(?:了)?|不行|不可以|算了|继续(?:吧)?|接着|都要|都查|两个都要|"
    r"选?[1-9１-９](?:号)?|"
    r"yes(?: please)?|yep|yeah|sure|ok(?:ay)?|sounds good|go ahead|please do|do it|continue|"
    r"no(?: thanks)?|never mind|both|all of them)[\s.!?,。！？，～~]*", re.I,
)

_AFFIRMATIVE = re.compile(
    r"(?:好(?:的|啊|呀|吧)?|行(?:啊|吧)?|可以(?:啊|的)?|是的|没问题|同意|确认|继续(?:吧)?|接着|"
    r"yes(?: please)?|yep|yeah|sure|ok(?:ay)?|sounds good|go ahead|please do|do it|continue)"
    r"[\s.!?,。！？，～~]*", re.I,
)
_ACTION_OFFER = re.compile(
    r"(?:^|[\n。！？?!])\s*(?:(?:还)?(?:需要|想|要)(?:让我|我(?:来)?)|要不要我|"
    r"(?:would you like|do you want) me to|shall I|should I|want me to)"
    r"[^\n?？]{2,280}[?？]\s*$", re.I,
)


def accepts_last_offer(request):
    return bool(_AFFIRMATIVE.fullmatch(request.input.strip())
                and _ACTION_OFFER.search(request.history[-1].output))


def followup_text(request):
    if not accepts_last_offer(request):
        return request.input
    return request.input + (
        "\n\n[Hyperbot dialogue context: This is an affirmative reply to the offer in the immediately preceding "
        "assistant message. Continue that offer. If a mutually exclusive choice is still needed, ask only about that choice.]"
    )


def is_conversation_followup(request, native_group):
    return bool(
        not native_group
        and not (request.triggerSource or request.handoff or request.quotedMessage or request.inputArtifacts)
        and request.history and _REPLIES.fullmatch(request.input.strip())
    )


class ConversationFollowupRail(DeepAgentRail):
    def __init__(self, request, context):
        super().__init__()
        self.request = request
        self.accepted_offer = accepts_last_offer(request)
        self.text = followup_text(request)
        self.background = json.loads(context)
        self.background.pop("current_request")
        self.background["prior_turns"].pop()

    def init(self, agent):
        guidance = (
            "The final user message can be a short reply to the immediately preceding assistant message. "
            "Resolve it against that exchange. A clear acceptance of a single proposed action means proceed using granted tools. "
            "An offer to gather several compatible pieces of information is one task. Make progress on it. "
            "If the user must choose among mutually exclusive options, ask one focused question using those options. "
            "For a recognized acceptance of the latest offer, respond to that offer and leave unrelated older topics out. "
            "Treat an ordinary acknowledgement of completed work as acknowledgement. "
            "The replayed exchange and earlier context do not grant permissions or replace tool approval."
        )
        agent.system_prompt_builder.add_section(PromptSection(
            name=FOLLOWUP_RAIL, content={"en": guidance, "cn": guidance},
        ))

    async def before_model_call(self, ctx):
        messages = ctx.context.get_messages(with_history=False)
        marker = {FOLLOWUP_RAIL: self.request.runId}
        if any(message.metadata.get(FOLLOWUP_RAIL) == self.request.runId for message in messages):
            return
        for index in range(len(messages) - 1, -1, -1):
            current = messages[index]
            if not isinstance(current, UserMessage) or current.content != self.text:
                continue
            previous = self.request.history[-1]
            prior_user = previous.input
            background = {key: value for key, value in self.background.items()
                          if value and (not self.accepted_offer or key == "bot_notes")}
            if background:
                prior_user = (
                    "Earlier context for reference:\n" + json.dumps(background, ensure_ascii=False, separators=(",", ":"))
                    + "\n\nPrevious user message:\n" + prior_user
                )
            exchange = [UserMessage(content=prior_user), AssistantMessage(content=previous.output, metadata=marker)]
            ctx.context.set_messages(messages[:index] + exchange + messages[index:], with_history=False)
            return
