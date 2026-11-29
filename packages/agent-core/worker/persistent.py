"""Agent Core PersistentAgent adapter for executions backed by the Hyperbot host."""

from base64 import b64decode, b64encode
from datetime import datetime
import json
from urllib.parse import urlparse

import httpx
from openjiuwen.core.foundation.llm import ModelClientConfig, ModelRequestConfig, ToolMessage
from openjiuwen.core.foundation.store.base_kv_store import BaseKVStore, BasedKVStorePipeline
from openjiuwen.core.foundation.tool import ToolCard
from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard
from openjiuwen.core.single_agent.interrupt.response import InterruptKind, InterruptRequest
from openjiuwen.harness.persistent_agent import (
    BudgetAdmission, BudgetReport, ConfirmReply, DirectMessageSource, ExecutionContext, InvocationRef, PermissionResponse,
    PersistentAgentSpec, PersistentBuildContext, PersistentPorts, RequestInput, execute_persistent_request, resume_persistent_request,
)
from openjiuwen.harness.persistent_agent.schema.events import AgentEvent
from openjiuwen.harness.persistent_agent.schema.session_record import SessionStateRecord, decode_interruption
from openjiuwen.harness.rails.interrupt.confirm_rail import ConfirmPayload
from openjiuwen.harness.rails.interrupt.interrupt_base import BaseInterruptRail, RejectResult
from openjiuwen.harness.schema.deep_agent_spec import RailSpec, TeamModelConfig, register_rail_provider
from persistent_group import HostGroupChat, native_message
from run_hooks import RUN_HOOK, build_run_hooks
from worker_protocol import HOST_REPLIES, HostRequest


HOST_GATE = "hyperbot_host_tools"


class CheckpointUnavailable(Exception):
    pass


class HostToolGate(BaseInterruptRail):
    interrupt_kind = InterruptKind.CONFIRM

    def __init__(self, names, results):
        super().__init__(tool_names=names)
        self.interrupt_owner = HOST_GATE
        self.results = results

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
        # Supply the host-owned tool result without invoking the registered client placeholder.
        return RejectResult(tool_result=result.content, tool_message=ToolMessage(
            content=result.content, tool_call_id=tool_call.id))


def build_host_gate(params, context):
    return HostToolGate(params["names"], context.extras[HOST_GATE])


register_rail_provider(HOST_GATE, build_host_gate)
register_rail_provider(RUN_HOOK, build_run_hooks)


class HostPorts:
    def __init__(self, http: httpx.AsyncClient, url: str, spec=None):
        self.http = http
        self.url = url
        self.spec = spec
        self.pause_calls = None
        self.commit_pauses = False

    async def call(self, operation: str, **body):
        request = {"operation": operation, **body}
        HostRequest.model_validate(request)
        response = await self.http.post(self.url, json=request)
        response.raise_for_status()
        if response.headers.get("x-hyperbot-agent-pause") == "1":
            self.commit_pauses = True
        reply = response.json()
        HOST_REPLIES[operation].model_validate(reply)
        return reply["value"]

    async def record(self, execution, event):
        # Replies already use Hyperbot's durable, coalesced public event stream.
        if event.event_type == "execution.paused" and event.payload.reason == "awaiting_confirmation":
            calls = await paused_tools(HostWindowStore(self), execution.session_id, execution.request_id,
                                       self.spec, execution.execution_id)
            if self.commit_pauses:
                await self.call("pause", event=event.model_dump(mode="json"), tools=calls)
            else:
                await self.call("record", event=event.model_dump(mode="json"))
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
    def __init__(self, host: HostPorts):
        self.host = host

    @staticmethod
    def pack(value):
        if isinstance(value, bytes):
            return {"encoding": "base64", "data": b64encode(value).decode("ascii")}
        return {"encoding": "text", "data": value}

    @staticmethod
    def unpack(value):
        if value is None:
            return None
        return b64decode(value["data"], validate=True) if value["encoding"] == "base64" else value["data"]

    async def set(self, key, value):
        await self.host.call("put", key=key, data=self.pack(value))

    async def exclusive_set(self, key, value, expiry=None):
        return await self.host.call("reserve", key=key, data=self.pack(value), expiresIn=expiry)

    async def get(self, key):
        return self.unpack(await self.host.call("get", key=key))

    async def exists(self, key):
        return await self.get(key) is not None

    async def delete(self, key):
        return await self.host.call("delete", key=key)

    async def get_by_prefix(self, prefix):
        entries = await self.host.call("scan", key=prefix)
        return {key: self.unpack(value) for key, value in entries.items()}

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


def persistent_spec(request, system, model_name, api_base, api_key):
    card = AgentCard(id=request.bot.id, name=request.bot.name, description="Hyperbot task")
    model = TeamModelConfig(
        model_client_config=ModelClientConfig(client_id=f"hyperbot-{request.bot.id}", client_provider="OpenAI",
                                              api_key=api_key, api_base=api_base, verify_ssl=True),
        model_request_config=ModelRequestConfig(model_name=model_name),
    )
    tools = [ToolCard(id=f"{request.runId}_{tool.name}", name=tool.name, description=tool.description,
                      input_params=tool.parameters, execution="client", stateless=True, parallel_safe=False) for tool in request.tools]
    rails = [RailSpec(type=HOST_GATE, params={"names": [tool.name for tool in tools]})] if tools else []
    if request.runHooks:
        rails.append(RailSpec(type=RUN_HOOK, params=request.runHooks.model_dump()))
    return PersistentAgentSpec(card=card, model=model, system_prompt=system, enable_task_loop=False,
                               enable_sys_operation=False, auto_create_workspace=False, enable_read_image_multimodal=False,
                               max_iterations=12 if tools else 4, tools=tools, rails=rails or None)


def host_client(grant):
    parsed = urlparse(grant.url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.port is None
            or parsed.path != "/internal/v1/agent-state" or parsed.params or parsed.query or parsed.fragment
            or parsed.username is not None or parsed.password is not None):
        raise ValueError("Invalid PersistentAgent host")
    return httpx.AsyncClient(headers={"Authorization": f"Bearer {grant.token}"}, timeout=4.0,
                             follow_redirects=False, trust_env=False)


async def paused_tools(window, session_id, run_id, spec, previous_execution_id):
    raw = await window.get(f"pa:{spec.card.id}:{session_id}:state")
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


async def run_persistent(request, spec, query, grant, progress, previous_execution_id=None, replies=None):
    execution = ExecutionContext(
        namespace_id="hyperbot", agent_id=request.bot.id, session_id=grant.sessionId or request.runId, request_id=request.runId,
        execution_id=grant.executionId, source_ref=request.runId, principal_ref=grant.principalId,
        config_version=str(request.botProfileVersion or 1), config_fingerprint=spec.fingerprint(), policy_revision="1",
        startup_scope=frozenset({request.bot.id}), source_scope=frozenset({request.runId}),
        capability_snapshot=spec.enabled_features,
    )
    async with host_client(grant) as http:
        host = HostPorts(http, grant.url, spec)
        window = HostWindowStore(host)
        group = HostGroupChat(host, grant.groupId) if grant.groupId else None
        results = {}
        confirmation = None
        if previous_execution_id is not None:
            calls = await paused_tools(window, execution.session_id, request.runId, spec, previous_execution_id)
            by_interrupt = {reply.interruptId: reply for reply in replies}
            if (len(by_interrupt) != len(replies) or set(by_interrupt) != {call["interruptId"] for call in calls}
                    or any(reply.image is not None for reply in replies)):
                raise CheckpointUnavailable()
            results = {call["callId"]: by_interrupt[call["interruptId"]] for call in calls}
            confirmation = ConfirmReply(responses=tuple(
                PermissionResponse(tool_call_id=call_id, choice="approve" if result.ok else "reject")
                for call_id, result in results.items()))
        context = PersistentBuildContext(execution=execution, session=create_agent_session(session_id=execution.session_id,
                                         card=spec.card, checkpointer=NoopCheckpointer()), ports=PersistentPorts(
                                             commit=host, budget=host, window_backend=window, group_chat=group), extras={HOST_GATE: results})
        if confirmation is None:
            if group is not None:
                source = native_message((await group.snapshot())["source"])
                kind = "group_message"
            else:
                source = DirectMessageSource(message_id=request.runId, sender_id=grant.principalId, sender_name=grant.principalName,
                                             received_at=datetime.fromisoformat(grant.receivedAt))
                kind = "direct_message"
            task = RequestInput(kind=kind, text=query, source=source, reply_target=grant.groupId or request.runId,
                                attachment_refs=tuple(item.id for item in request.inputArtifacts))
            events = execute_persistent_request(spec, context, task)
        else:
            events = resume_persistent_request(spec, context, confirmation)
        candidates = {}
        output_refs = None
        paused = False
        async for event in events:
            if event.event_type == "reply.delta" and progress is not None:
                progress.append(event.payload.text)
            elif event.event_type == "output.proposed" and event.payload.share_mode == "message":
                candidates[event.payload.output_id] = event.payload.text
            elif event.event_type == "execution.final" and event.payload.status == "completed":
                output_refs = event.payload.output_refs
            elif event.event_type == "execution.paused" and event.payload.reason == "awaiting_confirmation":
                paused = True

        if paused:
            if host.pause_calls is None:
                raise CheckpointUnavailable()
            return {"continuation": execution.execution_id.replace("-", ""), "tools": host.pause_calls}
        text = "".join(candidates[ref] for ref in output_refs or ())
        if not text.strip():
            raise RuntimeError("PersistentAgent did not commit an answer")
        return {"output": text}
