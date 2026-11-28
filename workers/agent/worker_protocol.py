"""Versioned HTTP and NDJSON models shared with the Hyperbot host."""

import json
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field
from pydantic.json_schema import models_json_schema


class ProtocolModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Bot(ProtocolModel):
    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=100)
    instructions: str = Field(min_length=1, max_length=4000)


class Turn(ProtocolModel):
    input: str = Field(min_length=1, max_length=12000)
    output: str = Field(min_length=1, max_length=64000)


class GroupMessage(ProtocolModel):
    authorKind: Literal["user", "bot"]
    authorName: str = Field(min_length=1, max_length=100)
    text: str = Field(min_length=1, max_length=64000)


class Handoff(ProtocolModel):
    fromBotId: str = Field(min_length=1, max_length=64)
    output: str = Field(min_length=1, max_length=12000)


def normalize_json_integer(value: object) -> object:
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


class ArtifactReference(ProtocolModel):
    id: str = Field(pattern=r"^[a-f0-9-]{36}$")
    name: str = Field(min_length=1, max_length=120)
    mediaType: Literal["text/plain", "text/markdown", "application/octet-stream"]
    size: Annotated[int, BeforeValidator(normalize_json_integer)] = Field(ge=0, le=8 * 1024 * 1024)


class ToolDefinition(ProtocolModel):
    name: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    version: str = Field(min_length=1, max_length=40)
    description: str = Field(min_length=1, max_length=5000)
    parameters: dict
    effect: Literal["read", "write", "user_input", "desktop", "handoff"]


def reject_boolean_version(value: object) -> object:
    if isinstance(value, bool):
        raise ValueError("protocol must be a number")
    return value


ProtocolVersion = Annotated[Literal[1], BeforeValidator(reject_boolean_version)]


class RunRequest(ProtocolModel):
    protocol: ProtocolVersion
    runId: str = Field(min_length=1, max_length=64)


class AgentHostGrant(ProtocolModel):
    url: str = Field(min_length=1, max_length=256)
    token: str = Field(pattern=r"^[a-f0-9]{64}$")
    executionId: str = Field(min_length=1, max_length=64)
    principalId: str = Field(min_length=1, max_length=64)
    principalName: str = Field(min_length=1, max_length=100)
    receivedAt: str = Field(min_length=1, max_length=64)
    groupId: str | None = Field(default=None, min_length=1, max_length=64)


class ExecutionRequest(RunRequest):
    bot: Bot
    input: str = Field(min_length=1, max_length=12000)
    triggerSource: Literal["schedule", "webhook", "composio"] | None = None
    history: list[Turn] = Field(max_length=8)
    historySummaries: list[Annotated[str, Field(min_length=1, max_length=4_000)]] = Field(default_factory=list, max_length=8)
    memories: list[str] = Field(max_length=5)
    groupHistory: list[GroupMessage] = Field(default_factory=list, max_length=8)
    handoff: Handoff | None = None
    inputArtifacts: list[ArtifactReference] = Field(default_factory=list, max_length=8)
    tools: list[ToolDefinition] = Field(default_factory=list, max_length=32)
    agentHost: AgentHostGrant | None = None


class NativeToolResume(ProtocolModel):
    request: ExecutionRequest
    agentHost: AgentHostGrant
    previousExecutionId: str = Field(min_length=1, max_length=64)


class Continuation(RunRequest):
    continuation: str = Field(pattern=r"^[a-f0-9]{32}$")
    persistent: NativeToolResume | None = None


class ToolReply(ProtocolModel):
    interruptId: str = Field(min_length=1, max_length=128)
    ok: bool
    content: str = Field(max_length=8192)
    image: str | None = Field(default=None, max_length=2_000_000, pattern=r"^iVBORw0KGgo[A-Za-z0-9+/=]+$")


class ResumeRequest(Continuation):
    replies: list[ToolReply] = Field(min_length=1, max_length=16)


class HealthReply(ProtocolModel):
    protocol: ProtocolVersion
    workerId: str = Field(pattern=r"^[a-f0-9]{32}$")


class WorkerToolCall(ProtocolModel):
    interruptId: str = Field(min_length=1, max_length=128)
    callId: str = Field(min_length=1, max_length=128)
    name: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    parameters: dict


class WorkerAnswer(RunRequest):
    # List whitespace explicitly so Rust and ECMAScript apply the same rule.
    output: str = Field(min_length=1, max_length=64_000, pattern=(
        "[^\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a"
        "\u2028\u2029\u202f\u205f\u3000\ufeff]"
    ))


class WorkerPause(RunRequest):
    continuation: str = Field(pattern=r"^[a-f0-9]{32}$")
    tools: list[WorkerToolCall] = Field(min_length=1, max_length=16)


class WorkerError(ProtocolModel):
    error: Literal[
        "unauthorized", "not_found", "worker_unavailable", "worker_instance_changed",
        "invalid_execution_id", "invalid_body_size", "invalid_request", "execution_cancelled",
        "continuation_unavailable", "execution_id_conflict", "worker_busy", "worker_timeout", "execution_failed",
    ]


class AnswerFrame(WorkerAnswer):
    type: Literal["result"]


class PauseFrame(WorkerPause):
    type: Literal["result"]


class OutputFrame(ProtocolModel):
    type: Literal["output"]
    text: str = Field(min_length=1, max_length=64_000)


class ErrorFrame(WorkerError):
    type: Literal["error"]
    status: Literal[409, 410, 502, 503, 504]


WIRE_MODELS = {model.__name__: model for model in (
    RunRequest, ExecutionRequest, Continuation, ResumeRequest, HealthReply, WorkerAnswer,
    WorkerPause, WorkerError, AnswerFrame, PauseFrame, OutputFrame, ErrorFrame,
)}


def json_schema():
    _, schema = models_json_schema([(model, "validation") for model in WIRE_MODELS.values()],
                                  title="Hyperbot Worker protocol v1")
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": "urn:hyperbot:worker:v1",
        **schema,
    }


if __name__ == "__main__":
    print(json.dumps(json_schema(), indent=2))
