"""Agent Core PersistentAgent adapter for executions backed by the Hyperbot host."""

from asyncio import CancelledError
from base64 import b64decode, b64encode
from contextlib import aclosing
from datetime import datetime
from hashlib import sha256
import json
import re
from urllib.parse import urlparse

import httpx
from openjiuwen.core.foundation.llm import (
    OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA, ModelClientConfig, ModelRequestConfig, ToolMessage, UserMessage,
)
from openjiuwen.core.foundation.store.base_kv_store import BaseKVStore, BasedKVStorePipeline
from openjiuwen.core.foundation.tool import ToolCard, ToolOutput
from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard
from openjiuwen.core.single_agent.interrupt.response import InterruptKind, InterruptRequest
from openjiuwen.harness.persistent_agent import (
    BudgetAdmission, BudgetReport, ConfirmReply, DirectMessageSource, ExecutionContext, InvocationRef, PermissionResponse,
    PersistentAgentSpec, PersistentBuildContext, PersistentPorts, RequestInput, abort_persistent_request,
    execute_persistent_request, resume_persistent_request,
)
from openjiuwen.harness.persistent_agent.schema.events import AgentEvent
from openjiuwen.harness.persistent_agent.schema.session_record import SessionStateRecord, decode_interruption
from openjiuwen.harness.rails.base import DeepAgentRail
from openjiuwen.harness.rails.interrupt.confirm_rail import ConfirmPayload
from openjiuwen.harness.rails.interrupt.interrupt_base import BaseInterruptRail, RejectResult
from openjiuwen.harness.schema.deep_agent_spec import RailSpec, TeamModelConfig, register_rail_provider
from conversation_followup import (
    FOLLOWUP_RAIL, ConversationFollowupRail, followup_text, is_conversation_followup,
)
from host_history import HOST_HISTORY, HostHistoryRail
from persistent_group import HostGroupChat, native_message
from read_evidence import read_progress_notice, read_receipt_message, read_tool_names
from reply_pacing import REPLY_PACING, ReplyPacingRail, fast_model_config, needs_deep_reply, supports_thinking_switch
from run_hooks import RUN_HOOK, build_run_hooks
from run_steering import RUN_STEERING, build_host_steering
from tool_discovery import DISCOVERY_RAIL, HostToolDiscoveryRail, discovery_params
from tool_effect_policy import configure_read_only_tools_from_request, ensure_patched
from tool_result_pressure import ensure_pressure_relief_patched
from worker_protocol import HOST_REPLIES, HostRequest


HOST_GATE = "hyperbot_host_tools"
RESUME_WINDOW = "hyperbot_resume_window"
EVIDENCE_FINALIZATION = "hyperbot_evidence_finalization"
TURN_BUDGET = "hyperbot_turn_budget"
TURN_BUDGET_SOURCE = "hyperbot_turn_budget_notice"
TURN_BUDGET_FINAL_SOURCE = "hyperbot_turn_budget_final_notice"
IMAGE_REFERENCE = re.compile(r"hyperbot-tool-image:([a-zA-Z0-9_-]+):([0-9a-f]{64})")


class CheckpointUnavailable(Exception):
    pass


class PersistentControl:
    """The native invocation context belongs to one Worker step."""

    def __init__(self):
        self.context: PersistentBuildContext | None = None

    async def cancel(self):
        if self.context is not None:
            await abort_persistent_request(self.context, reason="cancel")


class HostToolGate(BaseInterruptRail):
    interrupt_kind = InterruptKind.CONFIRM

    def __init__(self, names, results, window, accepts_images, read_names):
        super().__init__(tool_names=names)
        self.interrupt_owner = HOST_GATE
        self.results = results
        self.window = window
        self.accepts_images = accepts_images
        self.read_names = read_names

    async def before_model_call(self, ctx):
        if self.read_names and ctx.inputs.messages:
            notice = read_progress_notice(ctx.inputs.messages, self.window.run_id)
            if notice:
                # Agent Core rebuilds the provider window from the current context after these rails.
                await ctx.context.add_messages(notice)

    async def before_tool_call(self, ctx):
        if not ctx.extra.get("_skip_tool"):
            await super().before_tool_call(ctx)

    async def resolve_interrupt(self, ctx, tool_call, user_input, auto_confirm_config=None):
        if user_input is None:
            return self.interrupt(InterruptRequest(message="Hyperbot will resolve this tool call.",
                                                   payload_schema=ConfirmPayload.to_schema()))
        result = self.results.get(tool_call.id)
        if not isinstance(user_input, ConfirmPayload) or result is None or result.ok != user_input.approved:
            raise CheckpointUnavailable()
        # The Agent Core loop adds multimodal ToolOutput items as a user message after tool results.
        content = result.content
        output = content
        if result.ok and result.imageRef:
            if self.accepts_images:
                output = ToolOutput(success=True, data={"content": content, "multimodal": [{
                    "type": "image", "data_url": await self.window.image_url(result.imageRef),
                    "source": "Hyperbot", "source_path": tool_call.name, "keep_in_context": False,
                }]})
            else:
                content += " The selected model cannot view images."
                output = content
        if tool_call.name in self.read_names and not result.imageRef:
            message = read_receipt_message(self.window.run_id, tool_call.name, tool_call.id, result.ok, content)
        else:
            message = ToolMessage(content=content, tool_call_id=tool_call.id)
        return RejectResult(tool_result=output, tool_message=message)


class ResumeWindowRail(DeepAgentRail):
    def __init__(self, context):
        super().__init__()
        self.control = context.binding.control
        self.resumed = context.extras[RESUME_WINDOW]

    async def before_model_call(self, ctx):
        if not self.resumed:
            return
        self.resumed = False
        manager = self.control.window_switch_manager
        iteration = ctx.extra.get("_react_iteration", 0)
        if manager is not None and iteration > 1:
            # v0.1.21 resumes the confirmed tool batch before entering the next
            # iteration, so it does not emit AFTER_REACT_ITERATION for that batch.
            self.control.pending_iteration_seq = iteration - 1
            await manager.after_react_iteration(self.control)


class EvidenceFinalizationRail(DeepAgentRail):
    def init(self, agent):
        # The published rail is part of the PersistentAgent fingerprint. Configure
        # Agent Core's own final model call in both the current and derived config.
        agent.deep_config.on_max_iterations = "final_answer"
        if agent.react_agent is not None:
            agent.react_agent.config.on_max_iterations = "final_answer"


class TurnBudgetRail(DeepAgentRail):
    """Emit a single convergence reminder once a run nears its tool-iteration ceiling."""

    def __init__(self, max_iterations):
        super().__init__()
        self.max_iterations = max_iterations

    async def before_model_call(self, ctx):
        if ctx.extra.get("_finalizing_max_iterations") or not ctx.inputs.messages:
            return
        iteration = ctx.extra.get("_react_iteration")
        limit = ctx.extra.get("_iteration_limit") or self.max_iterations
        if not (isinstance(iteration, int) and isinstance(limit, int) and limit >= 4 and 1 <= iteration <= limit):
            return
        warn_at = min(5, max(2, limit // 5))
        remaining = limit - iteration + 1
        if remaining > warn_at:
            return
        seen = {
            m.metadata.get(OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA)
            for m in ctx.inputs.messages
            if isinstance(m, UserMessage)
        }
        if remaining == 1:
            if TURN_BUDGET_FINAL_SOURCE in seen:
                return
            source = TURN_BUDGET_FINAL_SOURCE
            notice = (
                f"Hyperbot turn budget: this is your FINAL iteration before the limit ({limit}). "
                "Do not call any more tools. Synthesize and output your complete final answer now "
                "from the evidence already collected."
            )
        else:
            if TURN_BUDGET_SOURCE in seen:
                return
            source = TURN_BUDGET_SOURCE
            notice = (
                f"Hyperbot turn budget: {remaining} tool iterations remain before the limit ({limit}). "
                "Stop starting new searches or broad exploration, finish only essential reads, "
                "and synthesize your final answer from the evidence already collected."
            )
        await ctx.context.add_messages(
            UserMessage(content=notice, metadata={OPENJIUWEN_MESSAGE_SOURCE_KIND_METADATA: source})
        )


def build_host_gate(params, context):
    return HostToolGate(params["names"], *context.extras[HOST_GATE])


register_rail_provider(HOST_GATE, build_host_gate)
register_rail_provider(FOLLOWUP_RAIL, lambda _params, context: ConversationFollowupRail(*context.extras[FOLLOWUP_RAIL]))
register_rail_provider(EVIDENCE_FINALIZATION, lambda _params, _context: EvidenceFinalizationRail())
register_rail_provider(TURN_BUDGET, lambda params, _context: TurnBudgetRail(params["max_iterations"]))
register_rail_provider(DISCOVERY_RAIL, lambda params, context: HostToolDiscoveryRail(
    **params, checkpoint=context.extras[DISCOVERY_RAIL], host=context.ports.commit))
register_rail_provider(HOST_HISTORY, lambda _params, context: HostHistoryRail(context))
register_rail_provider(RESUME_WINDOW, lambda _params, context: ResumeWindowRail(context))
register_rail_provider(RUN_HOOK, build_run_hooks)
register_rail_provider(REPLY_PACING, lambda params, context: ReplyPacingRail(context, params))
register_rail_provider(RUN_STEERING, build_host_steering)

ensure_patched()
ensure_pressure_relief_patched()


class HostPorts:
    def __init__(self, http: httpx.AsyncClient, url: str, spec=None):
        self.http = http
        self.url = url
        self.spec = spec
        self.pause_calls = None

    async def call(self, operation: str, **body):
        request = {"operation": operation, **body}
        HostRequest.model_validate(request)
        response = await self.http.post(self.url, json=request)
        response.raise_for_status()
        reply = response.json()
        HOST_REPLIES[operation].model_validate(reply)
        return reply["value"]

    async def record(self, execution, event):
        # Replies already use Hyperbot's durable, coalesced public event stream.
        if event.event_type == "execution.paused" and event.payload.reason == "awaiting_confirmation":
            calls = await paused_tools(HostWindowStore(self), execution.session_id, execution.request_id,
                                       self.spec, execution.execution_id)
            await self.call("pause", event=event.model_dump(mode="json"), tools=calls)
            self.pause_calls = calls
        elif event.event_type != "reply.delta":
            await self.call("record", event=event.model_dump(mode="json"))

    async def read_execution_log(self, execution, execution_id):
        events = await self.call("read", executionId=execution_id)
        return tuple(AgentEvent.model_validate(event) for event in events)

    async def admit(self, execution, model_call_id):
        admitted = await self.call("admit", modelCallId=model_call_id)
        return BudgetAdmission(**InvocationRef.from_execution(execution).model_dump(), model_call_id=model_call_id,
                               **({"status": "admitted", "reservation_ref": model_call_id} if admitted else
                                  {"status": "denied", "reason": "Hyperbot model call limit reached"}))

    async def report(self, execution, model_call_id, usage):
        await self.call("report", modelCallId=model_call_id, usage=usage.model_dump(mode="json"))
        return BudgetReport(**InvocationRef.from_execution(execution).model_dump(), model_call_id=model_call_id,
                            status="confirmed", receipt_ref=model_call_id)


class HostWindowStore(BaseKVStore):
    def __init__(self, host: HostPorts, run_id: str | None = None):
        self.host = host
        self.run_id = run_id
        self.images = {}
        self.references = {}

    async def image_url(self, digest):
        if digest not in self.images:
            data = await self.host.call("toolImage", digest=digest)
            if data is None or sha256(data.encode("ascii")).hexdigest() != digest:
                raise CheckpointUnavailable()
            mime = "jpeg" if data.startswith("/9j/") else "webp" if data.startswith("UklGR") else "png"
            url = f"data:image/{mime};base64,{data}"
            self.images[digest] = url
            self.references[url] = f"hyperbot-tool-image:{self.run_id}:{digest}"
        return self.images[digest]

    @staticmethod
    def image_parts(record):
        for message in record.get("messages", ()):
            content = message.get("content")
            if message.get("role") == "user" and isinstance(content, list):
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "image_url":
                        yield part

    @staticmethod
    def expire_image(part):
        part.clear()
        part.update(type="text", text="[Image from an earlier execution]")

    def pack(self, value):
        # Keep pixel data outside the checkpoint while preserving native message metadata.
        if isinstance(value, bytes):
            return {"encoding": "base64", "data": b64encode(value).decode("ascii")}
        if self.references and "data:image/" in value:
            record = json.loads(value)
            ending = record.get("ending") or {}
            for part in self.image_parts(record):
                image = part["image_url"]
                reference = self.references.get(image["url"])
                if reference and ending and ending.get("outcome") != "awaiting_confirmation":
                    self.expire_image(part)
                elif reference:
                    image["url"] = reference
            value = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        return {"encoding": "text", "data": value}

    async def unpack(self, value, *, restore_images=True):
        if value is None:
            return None
        if value["encoding"] == "base64":
            return b64decode(value["data"], validate=True)
        data = value["data"]
        if not restore_images or self.run_id is None or "hyperbot-tool-image:" not in data:
            return data
        record = json.loads(data)
        for part in self.image_parts(record):
            image = part["image_url"]
            match = IMAGE_REFERENCE.fullmatch(image["url"])
            if match and match[1] == self.run_id:
                image["url"] = await self.image_url(match[2])
            elif match:
                self.expire_image(part)
        return json.dumps(record, ensure_ascii=False, separators=(",", ":"))

    async def set(self, key, value):
        await self.host.call("put", key=key, data=self.pack(value))

    async def exclusive_set(self, key, value, expiry=None):
        return await self.host.call("reserve", key=key, data=self.pack(value), expiresIn=expiry)

    async def get(self, key, *, restore_images=True):
        return await self.unpack(await self.host.call("get", key=key), restore_images=restore_images)

    async def exists(self, key):
        return await self.get(key) is not None

    async def delete(self, key):
        return await self.host.call("delete", key=key)

    async def get_by_prefix(self, prefix):
        entries = await self.host.call("scan", key=prefix)
        return {key: await self.unpack(value) for key, value in entries.items()}

    async def delete_by_prefix(self, prefix, batch_size=None):
        await self.host.call("deletePrefix", key=prefix)

    async def mget(self, keys):
        return [await self.get(key) for key in keys]

    async def batch_delete(self, keys, batch_size=None):
        return sum([await self.delete(key) for key in keys])

    def pipeline(self):
        async def execute(operations):
            return [await getattr(self, method)(*arguments) for method, *arguments in operations]
        return BasedKVStorePipeline(execute)


def persistent_spec(request, system, model_name, api_base, api_key, native_group):
    configure_read_only_tools_from_request(request)
    paced = request.replyPacing == "adaptive-v1" and supports_thinking_switch(model_name) and not request.triggerSource
    card = AgentCard(id=request.bot.id, name=request.bot.name, description="Hyperbot task")
    model = TeamModelConfig(
        # SD's Hyperbot model gateway withholds tool-call arguments and only
        # forwards empty delta heartbeats. openjiuwen 0.1.21 does not count those
        # as progress (carries_output_token), so the default 60s stream_idle_timeout
        # aborts multi-megabyte tool-arg streams as idle_token. Disable idle so the
        # hosted gateway path can finish; overall request timeout still applies.
        model_client_config=ModelClientConfig(client_id=f"hyperbot-{request.bot.id}", client_provider="OpenAI",
                                              api_key=api_key, api_base=api_base, verify_ssl=True,
                                              stream_idle_timeout=None),
        model_request_config=fast_model_config(model_name) if paced else ModelRequestConfig(model_name=model_name),
    )
    tools = [ToolCard(id=f"{request.runId}_{tool.name}", name=tool.name, description=tool.description,
                      input_params=tool.parameters, execution="client", stateless=True, parallel_safe=False) for tool in request.tools]
    discovery = discovery_params(request)
    if discovery and request.toolCatalog:
        # Stable descriptors enter the checkpoint fingerprint. Selected schemas are loaded by the rail.
        tools.extend(ToolCard(id=f"{request.runId}_{item['name']}", name=item["name"], description=item["description"],
                              input_params={"type": "object"}, execution="client", stateless=True, parallel_safe=False)
                     for item in discovery["tools"] if "schemaDigest" in item)
    rails = [RailSpec(type=HOST_GATE, params={"names": [tool.name for tool in tools]})] if tools else []
    if paced:
        rails.append(RailSpec(type=REPLY_PACING, params={"deep": needs_deep_reply(request)}))
    if request.steeringRevision:
        rails.append(RailSpec(type=RUN_STEERING, params={"revision": request.steeringRevision}))
    if request.runHooks:
        rails.append(RailSpec(type=RUN_HOOK, params=request.runHooks.model_dump()))
    if is_conversation_followup(request, native_group):
        rails.append(RailSpec(type=FOLLOWUP_RAIL, params={}))
    if discovery:
        rails.append(RailSpec(type=DISCOVERY_RAIL, params=discovery))
    window = {}
    if request.hostHistory is not None:
        rails.append(RailSpec(type=HOST_HISTORY, params={}))
    if request.nativeWindowTokens is not None:
        rails.append(RailSpec(type=RESUME_WINDOW, params={}))
        window = {
            "enabled_features": {"construction", "window_management"},
            "context_engine_config": {"context_window_tokens": request.nativeWindowTokens},
        }
    if tools and request.nativeToolIterations:
        rails.append(RailSpec(type=TURN_BUDGET, params={"max_iterations": request.nativeToolIterations}))
    if tools and request.nativeFinalization == "final_answer":
        rails.append(RailSpec(type=EVIDENCE_FINALIZATION, params={}))
    return PersistentAgentSpec(card=card, model=model, system_prompt=system, enable_task_loop=False,
                               enable_sys_operation=False, auto_create_workspace=False, enable_read_image_multimodal=False,
                               max_iterations=request.nativeToolIterations if tools else None, tools=tools, rails=rails or None, **window)


def host_client(grant):
    parsed = urlparse(grant.url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.port is None
            or parsed.path != "/internal/v1/agent-state" or parsed.params or parsed.query or parsed.fragment
            or parsed.username is not None or parsed.password is not None):
        raise ValueError("Invalid PersistentAgent host")
    return httpx.AsyncClient(headers={"Authorization": f"Bearer {grant.token}"}, timeout=4.0,
                             follow_redirects=False, trust_env=False)


async def paused_tools(window, session_id, run_id, spec, previous_execution_id):
    raw = await window.get(f"pa:{spec.card.id}:{session_id}:state", restore_images=False)
    if raw is None:
        raise CheckpointUnavailable()
    record = SessionStateRecord.model_validate_json(raw)
    ending = record.ending
    if (record.agent_id != spec.card.id or record.session_id != session_id or ending is None
            or ending.request_id != run_id or ending.execution_id != previous_execution_id
            or ending.outcome != "awaiting_confirmation" or ending.spec_fingerprint != spec.fingerprint()
            or record.interruption is None):
        raise CheckpointUnavailable()
    interrupted = decode_interruption(record.interruption)
    calls = []
    allowed_names = {tool.name for tool in spec.tools or ()}
    for entry in interrupted.interrupted_tools.values():
        if entry.is_sub_agent or len(entry.interrupt_requests) != 1:
            raise CheckpointUnavailable()
        for call_id, request in entry.interrupt_requests.items():
            call = entry.paused_call or entry.tool_call
            if (call.id != call_id or call.name not in allowed_names or request.interrupt_owner != HOST_GATE
                    or request.interrupt_kind != InterruptKind.CONFIRM):
                raise CheckpointUnavailable()
            parameters = json.loads(call.arguments) if isinstance(call.arguments, str) else call.arguments
            if not isinstance(parameters, dict):
                raise CheckpointUnavailable()
            calls.append({"interruptId": request.interrupt_id, "callId": call_id, "name": call.name, "parameters": parameters})
    if not 0 < len(calls) <= 16 or len({call["interruptId"] for call in calls}) != len(calls):
        raise CheckpointUnavailable()
    return calls


async def validate_persistent(request, spec, grant, previous_execution_id):
    async with host_client(grant) as http:
        await paused_tools(HostWindowStore(HostPorts(http, grant.url)), grant.sessionId or request.runId,
                           request.runId, spec, previous_execution_id)


async def run_persistent(request, spec, query, grant, progress, accepts_images, control, previous_execution_id=None, replies=None):
    execution = ExecutionContext(
        namespace_id="hyperbot", agent_id=request.bot.id, session_id=grant.sessionId or request.runId, request_id=request.runId,
        execution_id=grant.executionId, source_ref=request.runId, principal_ref=grant.principalId,
        config_version=str(request.botProfileVersion or 1), config_fingerprint=spec.fingerprint(), policy_revision="1",
        startup_scope=frozenset({request.bot.id}), source_scope=frozenset({request.runId}),
        capability_snapshot=spec.enabled_features,
    )
    async with host_client(grant) as http:
        host = HostPorts(http, grant.url, spec)
        window = HostWindowStore(host, request.runId)
        group = HostGroupChat(host, grant.groupId) if grant.groupId else None
        results = {}
        confirmation = None
        if previous_execution_id is not None:
            calls = await paused_tools(window, execution.session_id, request.runId, spec, previous_execution_id)
            by_interrupt = {reply.interruptId: reply for reply in replies}
            if len(by_interrupt) != len(replies) or set(by_interrupt) != {call["interruptId"] for call in calls}:
                raise CheckpointUnavailable()
            results = {call["callId"]: by_interrupt[call["interruptId"]] for call in calls}
            confirmation = ConfirmReply(responses=tuple(
                PermissionResponse(tool_call_id=call_id, choice="approve" if result.ok else "reject")
                for call_id, result in results.items()))
        context = PersistentBuildContext(
            execution=execution,
            session=create_agent_session(session_id=execution.session_id, card=spec.card, checkpointer=NoopCheckpointer()),
            ports=PersistentPorts(commit=host, budget=host, window_backend=window, group_chat=group),
            extras={HOST_GATE: (results, window, accepts_images, read_tool_names(request)), RUN_STEERING: host,
                    DISCOVERY_RAIL: (window, f"pa:{spec.card.id}:{execution.session_id}:hyperbot_tool_search:", confirmation is not None),
                    REPLY_PACING: (request, spec.model, host, progress, confirmation is not None),
                    FOLLOWUP_RAIL: (request, query),
                    RESUME_WINDOW: confirmation is not None,
                    HOST_HISTORY: (request, spec, query, grant, confirmation is not None)},
        )
        if confirmation is None:
            if group is not None:
                source = native_message((await group.snapshot())["source"])
                kind = "group_message"
            else:
                source = DirectMessageSource(message_id=request.runId, sender_id=grant.principalId, sender_name=grant.principalName,
                                             received_at=datetime.fromisoformat(grant.receivedAt))
                kind = "direct_message"
            task = RequestInput(kind=kind, text=followup_text(request) if is_conversation_followup(request, group is not None) else query,
                                source=source, reply_target=grant.groupId or request.runId,
                                attachment_refs=tuple(item.id for item in request.inputArtifacts))
            events = execute_persistent_request(spec, context, task)
        else:
            events = resume_persistent_request(spec, context, confirmation)
        control.context = context
        candidates = {}
        output_refs = None
        paused = False
        cancelled = False
        async with aclosing(events):
            async for event in events:
                if event.event_type == "reply.delta" and progress is not None:
                    progress.append(event.payload.text)
                elif event.event_type == "output.proposed" and event.payload.share_mode == "message":
                    candidates[event.payload.output_id] = event.payload.text
                elif event.event_type == "execution.final":
                    cancelled = event.payload.status == "cancelled"
                    if event.payload.status == "completed":
                        output_refs = event.payload.output_refs
                elif event.event_type == "execution.paused" and event.payload.reason == "awaiting_confirmation":
                    paused = True

        if cancelled:
            raise CancelledError()
        if paused:
            if host.pause_calls is None:
                raise CheckpointUnavailable()
            return {"continuation": execution.execution_id.replace("-", ""), "tools": host.pause_calls}
        text = "".join(candidates[ref] for ref in output_refs or ())
        if not text.strip():
            raise RuntimeError("PersistentAgent did not commit an answer")
        return {"output": text}
