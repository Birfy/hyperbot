"""Agent Core PersistentAgent adapter for executions backed by the Hyperbot host."""

from base64 import b64decode, b64encode
from datetime import datetime
from urllib.parse import urlparse

import httpx
from openjiuwen.core.foundation.llm import ModelClientConfig, ModelRequestConfig
from openjiuwen.core.foundation.store.base_kv_store import BaseKVStore, BasedKVStorePipeline
from openjiuwen.core.session.agent import create_agent_session
from openjiuwen.core.session.checkpointer import NoopCheckpointer
from openjiuwen.core.single_agent import AgentCard
from openjiuwen.harness.persistent_agent import (
    BudgetAdmission, BudgetReport, DirectMessageSource, ExecutionContext, InvocationRef,
    PersistentAgentSpec, PersistentBuildContext, PersistentPorts, RequestInput, execute_persistent_request,
)
from openjiuwen.harness.persistent_agent.schema.events import AgentEvent
from openjiuwen.harness.schema.deep_agent_spec import TeamModelConfig


class HostPorts:
    def __init__(self, http: httpx.AsyncClient, url: str):
        self.http = http
        self.url = url

    async def call(self, operation: str, **body):
        response = await self.http.post(self.url, json={"operation": operation, **body})
        response.raise_for_status()
        return response.json()["value"]

    async def record(self, execution, event):
        # Replies already use Hyperbot's durable, coalesced public event stream.
        if event.event_type != "reply.delta":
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


async def run_persistent(request, system: str, query: str, model_name: str, api_base: str, api_key: str, progress):
    grant = request.agentHost
    parsed = urlparse(grant.url)
    if (parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.port is None
            or parsed.path != "/internal/v1/agent-state" or parsed.params or parsed.query or parsed.fragment
            or parsed.username is not None or parsed.password is not None or request.tools):
        raise ValueError("Invalid PersistentAgent host or unsupported permissions")

    card = AgentCard(id=request.bot.id, name=request.bot.name, description="Hyperbot task")
    model = TeamModelConfig(
        model_client_config=ModelClientConfig(client_id=f"hyperbot-{request.bot.id}", client_provider="OpenAI",
                                              api_key=api_key, api_base=api_base, verify_ssl=True),
        model_request_config=ModelRequestConfig(model_name=model_name),
    )
    spec = PersistentAgentSpec(card=card, model=model, system_prompt=system, enable_task_loop=False,
                               enable_sys_operation=False, auto_create_workspace=False, enable_read_image_multimodal=False,
                               max_iterations=4)
    execution = ExecutionContext(
        namespace_id="hyperbot", agent_id=request.bot.id, session_id=request.runId, request_id=request.runId,
        execution_id=grant.executionId, source_ref=request.runId, principal_ref=grant.principalId,
        config_version="1", config_fingerprint=spec.fingerprint(), policy_revision="1",
        startup_scope=frozenset({request.bot.id}), source_scope=frozenset({request.runId}),
        capability_snapshot=spec.enabled_features,
    )
    source = DirectMessageSource(message_id=request.runId, sender_id=grant.principalId, sender_name=grant.principalName,
                                 received_at=datetime.fromisoformat(grant.receivedAt))
    task = RequestInput(kind="direct_message", text=query, source=source, reply_target=request.runId)
    async with httpx.AsyncClient(headers={"Authorization": f"Bearer {grant.token}"}, timeout=4.0,
                                 follow_redirects=False, trust_env=False) as http:
        host = HostPorts(http, grant.url)
        context = PersistentBuildContext(execution=execution, session=create_agent_session(session_id=execution.session_id,
                                         card=card, checkpointer=NoopCheckpointer()), ports=PersistentPorts(
                                             commit=host, budget=host, window_backend=HostWindowStore(host)))
        candidates = {}
        output_refs = None
        async for event in execute_persistent_request(spec, context, task):
            if event.event_type == "reply.delta" and progress is not None:
                progress.append(event.payload.text)
            elif event.event_type == "output.proposed" and event.payload.share_mode == "message":
                candidates[event.payload.output_id] = event.payload.text
            elif event.event_type == "execution.final" and event.payload.status == "completed":
                output_refs = event.payload.output_refs

        text = "".join(candidates[ref] for ref in output_refs or ())
        if not text.strip():
            raise RuntimeError("PersistentAgent did not commit an answer")
        return {"output": text}
