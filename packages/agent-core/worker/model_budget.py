"""Use the host's budget port for Agent Core helper model invocations."""

from contextlib import asynccontextmanager
from uuid import uuid4

from openjiuwen.core.foundation.llm import Model
from openjiuwen.harness.persistent_agent.schema.protocol import ModelUsage

from persistent import HostPorts, host_client


class HelperBudgetDenied(Exception):
    pass


class MeteredModel(Model):
    def __init__(self, client_config, request_config, budget, admission_options=None):
        super().__init__(client_config, request_config)
        self.budget = budget
        self.denied = False
        self.failed = False
        self.admission_options = admission_options or {}

    async def invoke(self, *args, **kwargs):
        call_id = f"mc_{uuid4().hex}"
        if self.denied or not await self.budget.call("admit", modelCallId=call_id, **self.admission_options):
            self.denied = True
            raise HelperBudgetDenied()
        try:
            response = await super().invoke(*args, **kwargs)
        except Exception:
            self.failed = True
            await self.report(call_id, ModelUsage(status="unknown", reason="model call failed"))
            raise
        metadata = response.usage_metadata
        if metadata is None or metadata.input_tokens is None or metadata.output_tokens is None:
            usage = ModelUsage(status="unknown", reason="model returned no usage")
        else:
            usage = ModelUsage(status="known", input_tokens=metadata.input_tokens, output_tokens=metadata.output_tokens)
        await self.report(call_id, usage)
        return response

    async def report(self, call_id, usage):
        await self.budget.call("report", modelCallId=call_id, usage=usage.model_dump(mode="json"))


@asynccontextmanager
async def helper_model(client_config, request_config, grant):
    if grant is None:
        yield Model(client_config, request_config)
    else:
        async with host_client(grant) as http:
            yield MeteredModel(client_config, request_config, HostPorts(http, grant.url))
