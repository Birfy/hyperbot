"""Versioned HTTP and NDJSON models shared with the Hyperbot host."""

import json
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, RootModel
from pydantic.json_schema import models_json_schema


class ProtocolModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Bot(ProtocolModel):
    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=100)
    instructions: str = Field(min_length=1, max_length=4000)


class Turn(ProtocolModel):
    input: str = Field(min_length=1, max_length=64000)
    output: str = Field(min_length=1, max_length=64000)


class GroupMessage(ProtocolModel):
    authorKind: Literal["user", "bot"]
    authorName: str = Field(min_length=1, max_length=100)
    text: str = Field(min_length=1, max_length=64000)


class MessageQuote(ProtocolModel):
    messageId: str = Field(min_length=1, max_length=64)
    authorName: str = Field(min_length=1, max_length=100)
    text: str = Field(max_length=4000)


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
    mediaType: Literal["text/plain", "text/markdown", "application/octet-stream", "image/png", "image/jpeg", "image/webp"]
    size: Annotated[int, BeforeValidator(normalize_json_integer)] = Field(ge=0, le=32 * 1024 * 1024)


class ToolDefinition(ProtocolModel):
    discovery: Literal["auto", "eager", "deferred"] = "auto"
    name: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    version: str = Field(min_length=1, max_length=40)
    description: str = Field(min_length=1, max_length=5000)
    parameters: dict
    effect: Literal["read", "write", "user_input", "desktop", "handoff"]


ToolName = Annotated[str, Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")]
CatalogIdentifier = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")]


class ToolCatalogEntry(ProtocolModel):
    name: ToolName
    version: str = Field(min_length=1, max_length=40)
    description: str = Field(min_length=1, max_length=5000)
    effect: Literal["read", "write", "user_input", "desktop", "handoff"]
    schemaDigest: str = Field(pattern=r"^[0-9a-f]{64}$")


class ToolCatalog(ProtocolModel):
    id: CatalogIdentifier
    version: CatalogIdentifier
    entries: list[ToolCatalogEntry]


def reject_boolean_version(value: object) -> object:
    if isinstance(value, bool):
        raise ValueError("protocol must be a number")
    return value


ProtocolVersion = Annotated[Literal[1], BeforeValidator(reject_boolean_version)]


class RunRequest(ProtocolModel):
    protocol: ProtocolVersion
    runId: str = Field(min_length=1, max_length=64)


ModelId = Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,127}$")]


class ModelSelection(ProtocolModel):
    id: ModelId
    acceptsImages: bool


class ModelCatalogReply(ProtocolModel):
    defaultModelId: ModelId
    models: list[ModelSelection] = Field(min_length=1, max_length=128)


class CompactContextMessage(ProtocolModel):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=65_536)


class HostModelConnection(ProtocolModel):
    baseUrl: str = Field(min_length=1, max_length=2048)
    apiKey: str = Field(min_length=1, max_length=2048, repr=False)


class ModelBudgetGrant(ProtocolModel):
    url: str = Field(min_length=1, max_length=256)
    token: str = Field(pattern=r"^[a-f0-9]{64}$")
    modelConnection: HostModelConnection | None = None


class CompactContextRequest(RunRequest):
    model: ModelSelection | None = None
    usageHost: ModelBudgetGrant | None = None
    budget: int = Field(ge=80, le=4_000)
    messages: list[CompactContextMessage] = Field(min_length=1, max_length=513)


class CompactContextReply(RunRequest):
    processor: Literal["FullCompactProcessor"]
    output: str = Field(min_length=1, max_length=16_000)


class MemoryExtractionRequest(RunRequest):
    model: ModelSelection | None = None
    usageHost: ModelBudgetGrant | None = None
    statements: list[Annotated[str, Field(min_length=1, max_length=400)]] = Field(min_length=1, max_length=5)


class MemoryExtractionReply(RunRequest):
    indices: list[Annotated[int, Field(ge=0, le=4)]] = Field(max_length=5)


class MemoryReviewRequest(RunRequest):
    model: ModelSelection | None = None
    usageHost: ModelBudgetGrant | None = None
    text: str = Field(min_length=1, max_length=400)
    existing: list[Annotated[str, Field(min_length=1, max_length=400)]] = Field(min_length=1, max_length=8)


class MemoryReviewReply(RunRequest):
    kind: Literal["add", "skip", "replace"]
    index: int | None = Field(default=None, ge=0, le=7)


class MemoryRecallRequest(RunRequest):
    query: str = Field(max_length=8_192)
    documents: list[Annotated[str, Field(max_length=1_536)]] = Field(min_length=1, max_length=128)


class MemoryRecallReply(RunRequest):
    indices: list[Annotated[int, Field(ge=0, le=127)]] = Field(max_length=128)


class SkillSummary(ProtocolModel):
    name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")
    description: str = Field(min_length=1, max_length=180)


class SkillDiscoveryRequest(RunRequest):
    query: str = Field(min_length=1, max_length=256)
    skills: list[SkillSummary] = Field(min_length=1, max_length=1024)


class SkillDiscoveryReply(RunRequest):
    names: list[str] = Field(max_length=5)


class SkillResource(ProtocolModel):
    path: str = Field(max_length=88, pattern=r"^(references|assets|scripts)/([A-Za-z0-9][A-Za-z0-9_.-]*/)*[A-Za-z0-9][A-Za-z0-9_.-]*$")
    content: str = Field(min_length=1, max_length=4096)


class SkillLoadRequest(RunRequest):
    name: str = Field(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")
    markdown: str = Field(min_length=1, max_length=7168)
    resources: list[SkillResource] = Field(default_factory=list, max_length=8)


class SkillLoadReply(RunRequest):
    description: str = Field(min_length=1, max_length=180)
    content: str = Field(min_length=1, max_length=8192)
    resources: list[SkillResource] = Field(default_factory=list, max_length=8)


class WebpageReadRequest(RunRequest):
    url: str = Field(max_length=2048)
    extended: bool = False


class WebpageReadReply(RunRequest):
    reason: Literal["http_status", "timeout", "transport_error", "parse_failed", "unsupported_content", "invalid_source", "unsupported_encoding"] | None = None
    httpStatus: int | None = Field(default=None, ge=100, le=599)
    status: Literal["ok", "unavailable"]
    url: str = Field(max_length=2048)
    title: str = Field(max_length=160)
    text: str = Field(max_length=131072)
    truncated: bool


class AttachmentReadRequest(RunRequest):
    format: Literal["pdf", "docx", "xlsx", "pptx", "zip", "mp3", "wav"]
    data: str = Field(min_length=4, max_length=44739244, pattern=r"^[A-Za-z0-9+/]+={0,2}$")
    offset: int = Field(ge=0, le=100000)
    member: str | None = Field(default=None, min_length=1, max_length=512, pattern=r"^[^\x00-\x1f\x7f]+$")


class AttachmentReadReply(RunRequest):
    text: str = Field(max_length=6000)
    nextOffset: int | None = Field(ge=1, le=100000)
    preview: Annotated[str, Field(max_length=2_000_000, pattern=r"^/9j/[A-Za-z0-9+/]*={0,2}$")] | None = None


McpName = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.-]{1,128}$")]
McpRevision = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class McpEndpoint(ProtocolModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9-]{0,39}$")
    url: str = Field(min_length=1, max_length=2048)
    authorization: str | None = Field(default=None, max_length=4096, pattern=r"^[ -~]+$")
    transport: Literal["streamable-http", "sse"] = "streamable-http"


McpProcessPath = Annotated[str, Field(min_length=1, max_length=2048, pattern=r"^[^\x00]+$")]
McpEnvironmentKey = Annotated[str, Field(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")]
McpProcessArgument = Annotated[str, Field(max_length=4096, pattern=r"^[^\x00]*$")]
McpResourceUri = Annotated[str, Field(max_length=2048, pattern=r"^[A-Za-z][A-Za-z0-9+.-]*:[^\x00-\x20\x7f]+$")]


class McpStdioEndpoint(ProtocolModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9-]{0,39}$")
    transport: Literal["stdio"]
    command: McpProcessPath
    args: list[McpProcessArgument] = Field(default_factory=list, max_length=32)
    cwd: McpProcessPath | None = None
    env: dict[McpEnvironmentKey, McpProcessArgument] = Field(default_factory=dict, max_length=24)


McpConnection = McpEndpoint | McpStdioEndpoint


class McpDiscoverRequest(RunRequest):
    server: McpConnection
    names: list[McpName] = Field(min_length=1, max_length=32)


class McpCatalogTool(ProtocolModel):
    name: McpName
    description: str = Field(min_length=1, max_length=3000)
    parameters: dict
    revision: McpRevision


class McpDiscoverReply(RunRequest):
    tools: list[McpCatalogTool] = Field(max_length=32)


class McpCallRequest(RunRequest):
    server: McpConnection
    name: McpName
    revision: McpRevision
    arguments: dict


class McpCallReply(RunRequest):
    status: Literal["completed", "changed", "unavailable", "failed"]
    content: str = Field(max_length=4096)
    errorCode: str | None = Field(default=None, pattern=r"^[-A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


class McpResourceDiscoverRequest(RunRequest):
    server: McpConnection
    uris: list[McpResourceUri] = Field(min_length=1, max_length=32)


class McpCatalogResource(ProtocolModel):
    uri: McpResourceUri
    description: str = Field(min_length=1, max_length=3000)
    revision: McpRevision


class McpResourceDiscoverReply(RunRequest):
    resources: list[McpCatalogResource] = Field(max_length=32)


class McpResourceReadRequest(RunRequest):
    server: McpConnection
    uri: McpResourceUri
    revision: McpRevision


class AgentHostGrant(ProtocolModel):
    url: str = Field(min_length=1, max_length=256)
    token: str = Field(pattern=r"^[a-f0-9]{64}$")
    executionId: str = Field(min_length=1, max_length=64)
    sessionId: str | None = Field(default=None, min_length=1, max_length=64)
    principalId: str = Field(min_length=1, max_length=64)
    principalName: str = Field(min_length=1, max_length=100)
    receivedAt: str = Field(min_length=1, max_length=64)
    groupId: str | None = Field(default=None, min_length=1, max_length=64)
    modelConnection: HostModelConnection | None = None


class RunHooks(ProtocolModel):
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")
    guidance: list[Annotated[str, Field(min_length=1, max_length=600)]] = Field(max_length=8)
    deniedTools: list[Annotated[str, Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")]] = Field(max_length=32)


class TeamDraft(ProtocolModel):
    author: str = Field(min_length=1, max_length=80)
    status: Literal["available", "unavailable"]
    output: str | None = Field(default=None, max_length=3000)


class ExecutionRequest(RunRequest):
    bot: Bot
    runHooks: RunHooks | None = None
    model: ModelSelection | None = None
    botProfileVersion: Annotated[int, Field(ge=1, le=2**53 - 1), BeforeValidator(normalize_json_integer)] | None = None
    input: str = Field(min_length=1, max_length=64000)
    protectedInstructions: str | None = Field(default=None, min_length=1, max_length=96000)
    triggerSource: Literal["schedule", "webhook", "composio"] | None = None
    history: list[Turn] = Field(max_length=8)
    historySummaries: list[Annotated[str, Field(min_length=1, max_length=4_000)]] = Field(default_factory=list, max_length=8)
    memories: list[str] = Field(max_length=5)
    groupHistory: list[GroupMessage] = Field(default_factory=list, max_length=8)
    handoff: Handoff | None = None
    inputArtifacts: list[ArtifactReference] = Field(default_factory=list, max_length=8)
    quotedMessage: MessageQuote | None = None
    tools: list[ToolDefinition] = Field(default_factory=list)
    toolCatalog: ToolCatalog | None = None
    agentHost: AgentHostGrant | None = None
    replyPacing: Literal["adaptive-v1"] | None = None
    steeringRevision: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    nativeFinalization: Literal["final_answer"] | None = None
    nativeToolIterations: Annotated[int, Field(ge=1, le=2**53 - 1), BeforeValidator(normalize_json_integer)] | None = None
    teamDrafts: list[TeamDraft] | None = Field(default=None, max_length=4)
    nativeWindowTokens: Annotated[int, Field(ge=1, le=2**53 - 1), BeforeValidator(normalize_json_integer)] | None = None
    hostHistory: list[Turn] | None = Field(default=None, max_length=256)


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
    content: str = Field(max_length=32_768)
    imageRef: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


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
    opening: Literal[True] | None = None
    text: str = Field(min_length=1, max_length=64_000)


class ErrorFrame(WorkerError):
    type: Literal["error"]
    status: Literal[409, 410, 502, 503, 504]


HostIdentifier = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:\-]{1,128}$")]
HostTimestamp = Annotated[str, Field(pattern=(
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?"
    r"(Z|[+-][0-9]{2}:[0-9]{2})$"
))]
HostReferences = Annotated[list[HostIdentifier], Field(max_length=128)]
HostNonnegativeInteger = Annotated[int, Field(ge=0, le=2**53 - 1), BeforeValidator(normalize_json_integer)]
HostExpirySeconds = Annotated[int, Field(ge=1, le=86_400), BeforeValidator(normalize_json_integer)]


class HostEventEnvelope(ProtocolModel):
    schema_version: ProtocolVersion
    event_id: str = Field(pattern=r"^evt_[a-f0-9]{64}$")
    namespace_id: Literal["hyperbot"]
    agent_id: HostIdentifier
    session_id: HostIdentifier
    request_id: HostIdentifier
    execution_id: HostIdentifier
    source_ref: HostIdentifier
    local_seq: Annotated[int, Field(ge=1, le=2**53 - 1), BeforeValidator(normalize_json_integer)]
    occurred_at: HostTimestamp
    visibility: Literal["private", "progress", "candidate"]
    correlation_refs: HostReferences


class HostProgressEvent(HostEventEnvelope):
    event_type: Literal[
        "participation.decided", "execution.started", "progress.updated", "reply.delta", "model.completed",
        "tool.intent", "tool.completed", "window.switched",
    ]
    payload: dict


class HostOutputPayload(ProtocolModel):
    output_id: HostIdentifier
    target_ref: HostIdentifier
    share_mode: Literal["message", "attachment", "upload", "link"]
    text: str | None = Field(default=None, max_length=65_536)
    file_ref: HostIdentifier | None = None
    file_path: str | None = Field(default=None, max_length=1024)
    file_size: HostNonnegativeInteger | None = None
    dependency_refs: HostReferences = Field(default_factory=list)


class HostOutputEvent(HostEventEnvelope):
    event_type: Literal["output.proposed"]
    payload: HostOutputPayload


class HostPausePayload(ProtocolModel):
    reason: Literal["awaiting_confirmation", "stopped", "budget_denied", "context_unfit", "error"]
    intercepted: list[dict] = Field(default_factory=list, max_length=64)
    detail: str | None = Field(default=None, max_length=4096)
    output_refs: HostReferences = Field(default_factory=list)


class HostPauseEvent(HostEventEnvelope):
    event_type: Literal["execution.paused"]
    payload: HostPausePayload


class HostFinalPayload(ProtocolModel):
    status: Literal["completed", "ignored", "cancelled", "failed"]
    output_refs: HostReferences = Field(default_factory=list)
    artifact_refs: HostReferences = Field(default_factory=list)
    reason: str | None = Field(default=None, max_length=4096)


class HostFinalEvent(HostEventEnvelope):
    event_type: Literal["execution.final"]
    payload: HostFinalPayload


HostEvent = HostProgressEvent | HostOutputEvent | HostPauseEvent | HostFinalEvent


class HostRecord(ProtocolModel):
    operation: Literal["record"]
    event: HostEvent


class HostPause(ProtocolModel):
    operation: Literal["pause"]
    event: HostPauseEvent
    tools: list[WorkerToolCall] = Field(min_length=1, max_length=16)


class HostRead(ProtocolModel):
    operation: Literal["read"]
    executionId: HostIdentifier


class HostAdmit(ProtocolModel):
    operation: Literal["admit"]
    modelCallId: HostIdentifier
    auxiliary: Literal["reply_opening"] | None = None


class HostMeasuredUsage(ProtocolModel):
    status: Literal["known"]
    input_tokens: HostNonnegativeInteger
    output_tokens: HostNonnegativeInteger
    reason: str | None = Field(default=None, max_length=4096)


class HostUnmeasuredUsage(ProtocolModel):
    status: Literal["unknown"]
    input_tokens: None = None
    output_tokens: None = None
    reason: str = Field(min_length=1, max_length=4096)


class HostReport(ProtocolModel):
    operation: Literal["report"]
    modelCallId: HostIdentifier
    usage: HostMeasuredUsage | HostUnmeasuredUsage


class HostGroup(ProtocolModel):
    operation: Literal["group"]


class HostToolImage(ProtocolModel):
    operation: Literal["toolImage"]
    digest: str = Field(pattern=r"^[0-9a-f]{64}$")


class HostToolImageReply(ProtocolModel):
    # Base64 encoding of an attachment up to the 8 MiB upload limit.
    value: Annotated[str, Field(max_length=11_184_812, pattern=r"^(?:iVBORw0KGgo|/9j/|UklGR)[A-Za-z0-9+/=]+$")] | None


class HostToolSchemas(ProtocolModel):
    operation: Literal["toolSchemas"]
    names: list[ToolName] = Field(min_length=1, max_length=5)


class HostToolSchemasReply(ProtocolModel):
    value: list[ToolDefinition] = Field(max_length=5)


class HostSteeringPull(ProtocolModel):
    operation: Literal["steeringPull"]


class HostSteeringMark(ProtocolModel):
    operation: Literal["steeringOffer", "steeringAck"]
    ids: list[HostIdentifier] = Field(min_length=1, max_length=8)


class HostSteeringInstruction(ProtocolModel):
    id: HostIdentifier
    text: str = Field(min_length=1, max_length=2000)
    received: bool


class HostSteeringReply(ProtocolModel):
    value: list[HostSteeringInstruction] = Field(max_length=8)


class HostTextWindow(ProtocolModel):
    encoding: Literal["text"]
    data: str = Field(max_length=1_500_000)


class HostBinaryWindow(ProtocolModel):
    encoding: Literal["base64"]
    data: str = Field(max_length=1_500_000, pattern=r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$")


HostWindowData = HostTextWindow | HostBinaryWindow


class HostWindowLookup(ProtocolModel):
    operation: Literal["get", "scan", "delete", "deletePrefix"]
    key: str = Field(min_length=1, max_length=512)


class HostWindowWrite(ProtocolModel):
    operation: Literal["put", "reserve"]
    key: str = Field(min_length=1, max_length=512)
    data: HostWindowData
    expiresIn: HostExpirySeconds | None = None


class HostRequest(RootModel[HostRecord | HostPause | HostRead | HostAdmit | HostReport | HostGroup | HostToolImage | HostToolSchemas | HostSteeringPull | HostSteeringMark | HostWindowLookup | HostWindowWrite]):
    pass


class HostCommitReply(ProtocolModel):
    value: None


class HostBooleanReply(ProtocolModel):
    value: bool


class HostDeleteReply(ProtocolModel):
    value: HostNonnegativeInteger


class HostWindowReply(ProtocolModel):
    value: HostWindowData | None


class HostScanReply(ProtocolModel):
    value: dict[str, HostWindowData]


class HostHistoryReply(ProtocolModel):
    value: list[HostEvent]


class HostGroupMessage(ProtocolModel):
    id: HostIdentifier
    groupId: HostIdentifier
    authorKind: Literal["user", "bot"]
    authorId: HostIdentifier
    authorName: str = Field(min_length=1, max_length=100)
    source: Literal["chat", "webhook", "schedule", "composio", "artifact"] | None = None
    text: str = Field(max_length=64_000)
    mentionedBotIds: list[HostIdentifier]
    artifacts: list[ArtifactReference] = Field(default_factory=list)
    at: HostTimestamp
    runId: HostIdentifier | None


class HostGroupContext(ProtocolModel):
    groupId: HostIdentifier
    name: str = Field(min_length=1, max_length=100)
    source: HostGroupMessage
    messages: list[HostGroupMessage] = Field(max_length=32)


class HostGroupReply(ProtocolModel):
    value: HostGroupContext


class HostError(ProtocolModel):
    error: Literal["not_found", "invalid_execution_grant", "invalid_agent_state", "agent_state_conflict"]


HOST_REPLIES = {
    "record": HostCommitReply, "pause": HostCommitReply, "read": HostHistoryReply, "admit": HostBooleanReply, "report": HostCommitReply,
    "group": HostGroupReply, "toolImage": HostToolImageReply, "steeringPull": HostSteeringReply, "steeringOffer": HostCommitReply, "steeringAck": HostCommitReply, "get": HostWindowReply, "scan": HostScanReply, "delete": HostDeleteReply,
    "deletePrefix": HostDeleteReply, "put": HostBooleanReply, "reserve": HostBooleanReply, "toolSchemas": HostToolSchemasReply,
}


WIRE_MODELS = {model.__name__: model for model in (
    RunRequest, ExecutionRequest, ToolCatalogEntry, Continuation, ResumeRequest, HealthReply, ModelCatalogReply, CompactContextRequest, CompactContextReply,
    MemoryExtractionRequest, MemoryExtractionReply, MemoryReviewRequest, MemoryReviewReply, MemoryRecallRequest, MemoryRecallReply,
    SkillDiscoveryRequest, SkillDiscoveryReply, SkillLoadRequest, SkillLoadReply, AttachmentReadRequest, AttachmentReadReply, WebpageReadRequest, WebpageReadReply,
    McpDiscoverRequest, McpDiscoverReply, McpCallRequest, McpCallReply, McpResourceDiscoverRequest,
    McpResourceDiscoverReply, McpResourceReadRequest, WorkerAnswer,
    WorkerPause, WorkerError, AnswerFrame, PauseFrame, OutputFrame, ErrorFrame,
    HostRequest, HostError, *dict.fromkeys(HOST_REPLIES.values()),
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
