# HTTP API and TypeScript SDK

The API uses `/v1` paths. Pass `Authorization: Bearer <credential>` and send `Content-Type: application/json` for JSON requests. An application with allowed origins also sends a matching `Origin` header. Use `GET /v1/capabilities` to discover the server features and tools available to the credential.

Use the [installation guide](getting-started.md#browser-applications) to issue a scoped credential. Application credentials stay on the server. Reference clients give browsers a separate session.

For the SDK integration guide and complete signatures, see [TypeScript SDK guide](sdk-guide.md) and [method index](sdk-reference.md). For a runnable external project using release tarballs, see [Build a conversation](sdk-first-app.md).

## SDK example

```ts
import { randomUUID } from "node:crypto";
import { HyperbotClient } from "@hyperbot/sdk";

const client = new HyperbotClient("http://127.0.0.1:8701", process.env.HYPERBOT_APP_TOKEN!);
const bot = await client.createBot("Atlas", "Summarize release risks and cite the supplied evidence.");
const chat = await client.createConversation(bot.id, randomUUID(), { reuseExisting: true });
const run = await client.sendMessage(chat.id, "Give me a release readiness checklist.", randomUUID());
const follow = AbortSignal.timeout(60_000);
const final = await client.waitForRun(run.id, (event) => console.log(event.type), follow);
console.log(final.output);
```

For a standalone task, use `createRun(botId, input, key)`. Add `{ conversationId, artifactIds }` to link a conversation or files. Use `runs({ state, before, limit })` to page through runs, `runSummary` to inspect the current attempt, and `runContext` to inspect context for a specific attempt.

From a checkout, import from `./packages/sdk/dist/index.js` after building. In a downstream application, install the SDK and contracts archives from the [versioned distribution](releases/v0.0.1.md). The SDK imports `@hyperbot/contracts` from its own package dependency. The client preserves a reverse proxy path on its base URL. Its optional `requestTimeoutMs` bounds regular requests and SSE connection setup. Pass an `AbortSignal` to stop an open stream or cancel an in-flight SDK call. The optional `fetch` uses the caller's Fetch implementation.

For the HTTP error contract, run diagnostics, and recovery guidance, see [Errors and recovery](errors.md).

## API map

| Use | Main endpoints | SDK |
| --- | --- | --- |
| Health and identity | `GET /v1/health`, `/v1/capabilities`, `/v1/me` | `health`, `capabilities`, `currentUser` |
| Bot profiles | `GET/POST /v1/bots`, `GET/PATCH /v1/bots/:id` | `listBots`, `createBot`, `getBot`, `updateBot` |
| Bot model choices | `GET /v1/models` | `listModels` |
| Conversations | `POST /v1/conversations`, `GET /v1/conversations/:id`, `/members`, `/messages` | `createConversation`, `conversationChat`, `postMessage` |
| Groups | `GET/POST /v1/groups`, `GET /v1/groups/:id/members`, `POST /v1/groups/:id/messages` | `createGroup`, `addGroupMember`, `postGroupMessage`, `groupChat` |
| Runs | `GET/POST /v1/runs`, `GET /v1/runs/:id/summary`, `POST /v1/runs/:id/cancel` | `createRun`, `runSummary`, `cancelRun` |
| Private specialists | `GET /v1/runs/:id/summary`, existing child run endpoints | `listSubagents`, `waitForRun`, `steerRun`, `cancelRun` |
| Memory | `GET/POST /v1/bots/:id/memories`, `PATCH /v1/bots/:id/memories/:memoryId` | `addMemory`, `listMemories`, `updateMemory`, `memoryHistory`, `deleteMemory` |
| Automatic Bot memory | `GET/PUT /v1/bots/:id/memory-capture` | `memoryCapture`, `setMemoryCapture` |
| Actions | `GET /v1/actions/inbox`, `POST /v1/actions/:id/resolve` | `listActions`, `actionInbox`, `resolveAction` |
| Files and delivery | `POST /v1/artifacts/uploads`, `GET /v1/artifacts/:id/image`, `/download`, `GET /v1/runs/:id/artifacts`, `/deliveries` | `uploadArtifact`, `artifactImage`, `downloadArtifact`, `listArtifacts`, `publishArtifact`, `retryResultDelivery` |

Use `Idempotency-Key` for task submissions and mutations that support replay. Reuse the key with the same logical payload if a response is lost. A changed payload for the same key may return `409`. On `503 capability_unavailable`, check the returned feature ID. Stale attempt-sensitive requests return either the current run or `409 run_attempt_changed`, depending on the operation.

### Bot models

`client.listModels()` returns the deployment default and selectable model IDs with their image capability. Model choices come from the configured worker provider and can be curated by a server extension. Providers without a working `/models` listing still offer the configured default. Discovered alternatives use text capabilities until the catalog explicitly declares image support.

An owner can call `client.updateBot(botId, { modelId, expectedVersion })`. Pass `null` to inherit the Worker default. The model choice is part of the Bot profile revision recorded at enqueue. An inheriting run records the Worker default when it first prepares execution. Attempts and supported continuations keep the recorded selection. Inspect the resolved model using `client.runContext(runId)` after context preparation.

## Trusted host execution

Install `trustedHostExecutionPlugin` from `@hyperbot/execution` in the server or embedded profile. Each configured
entry binds an authenticated application and user to an existing execution Bot. The run uses that Bot's granted tools.
The host supplies the run input, history, and context revision directly. Dedicated host executions have no Hyperbot
conversation. The host supplies the history and granted tool catalog. The selected profile controls Bot memory recall and extraction; use a dedicated Bot per trust boundary and configure its memory policy explicitly.
When the host subject owns that Bot, Hyperbot also mounts `search_bot_memory` / `read_bot_memory` and (if granted) `propose_bot_memory` / `revise_bot_memory` on the host run—memories stay Bot-scoped, not conversation-scoped. Group chats and automation triggers still omit these tools.

```ts
const execution = await client.submitHostExecution({
  version: 1,
  externalId: "research-task-17",
  input: "Summarize the new findings.",
  modelRoute: "research-gateway",
  context: {
    revision: "branch-v4",
    history: [{ id: "turn-3", input: "Read the report.", output: "The report is ready." }],
    protectedInstructions: "Use the supplied source references.",
  },
  budget: { maxModelCalls: 5 },
});
```

Use the same external ID and payload to replay submission. A different payload under the same ID returns a conflict.
Use `getHostExecution(externalId)`, `cancelHostExecution(externalId, expectedAttempt)` and
`hostExecutionEvents(externalId, cursor, signal)` to read, stop or replay work. The embedded
`openHyperbot(...).hostExecutions` service accepts the same submission with a trusted `Principal`.
Use `subscribe(externalId, cursor, principal, signal)` to replay and follow the same event log in-process.
For long-running HTTP executions, reopen the event stream with the latest event ID when the server rotates the connection.
Both interfaces bind the ID to the configured subject. Existing tool actions use the normal approval API.
For a service principal, its human operator handles those approvals using an application credential for the same app.

A route alias maps to a versioned operator-installed OpenAI-compatible endpoint, credential, and model ID.
Host requests contain the alias. Hyperbot supplies the registered endpoint and credential only to the active
local Worker. Set the profile version when changing its Bot or trust binding, and the route version when changing
model routing identity. The same binding must be available to resume an interrupted task.
An installed route can use `mode: "execution"` for a host-operated model gateway. Configure the gateway
base and its credential on the profile. Submit the route alias and a `model` with `id` and `acceptsImages`.
The Worker calls `<base>/<externalId>/v1/chat/completions` with the selected model. The gateway can use the
external ID to look up that execution's provider and authorization. Fixed routes continue to select their
model from the profile.
Set `context.windowTokens` to the input window after reserving model output if the host wants supplied turns
and in-flight messages to share the native Agent Core window. The Worker imports the supplied turns once.
It compacts older turns when they would fill the initial window and applies native window management as
the task accumulates more messages and tool results. The host can keep the original conversation transcript.
This mode accepts up to 256 supplied turns within the 2 MiB submission limit. Host gateways can identify
the initial summary request via the `X-Hyperbot-Model-Purpose: context-compaction` header.
Saved requests without `windowTokens` continue to use the profile's existing context strategy.
The model-call budget applies to the whole attempt, including compaction and calls after approval.

For an eligible interruption or execution failure, call `retryHostExecution(externalId, expectedAttempt)`
over HTTP or `hostExecutions.retry(externalId, principal, expectedAttempt)` in-process. Use the failed
attempt number. A retry queues the same run ID with an incremented attempt and the original submission.
Repeating the expected attempt returns the existing run. Continue at the last event cursor to see the new attempt.
Runs with prior external waits, known side effects, or an unknown tool outcome require their original recovery procedure.

### Versioned tool catalogs

Enroll allowed catalog references in the trusted host profile's `toolCatalogs` and select one on submission
with `toolCatalog: { id: "research-tools", version: "3" }`. The selected reference is part of the idempotent
request and appears in the execution response. Retain the catalog version while executions using it are active.

A scoped provider implements `catalog.list(scope, reference)` to return granted entries with their names, descriptions,
versions, effects, and schema digests. It implements `catalog.resolve(scope, reference, name)` to recheck the grant and
return the selected tool's full definition and binding. Compute the digest with `toolSchemaDigest(parameters)`
from `@hyperbot/core`. Keep both operations local and synchronous. A host can cache its catalog metadata and
resolve schemas from its own versioned storage.

Hyperbot snapshots the granted descriptors and provider bindings. Agent Core's `tool_search` ranks those descriptors and
loads schemas for the selected matches over the execution's private channel. Hyperbot checks the binding, schema
digest, and arguments again before dispatch or recovery. To publish a changed schema, offer a new catalog version
and keep the previous version installed for active runs. The tool metadata still shares the Worker request size
limit with the run context. The same catalog feature supports eager tools through the existing scoped provider
`definitions` method. Keep catalog names distinct from eager tools and reserve `tool_search` for Agent Core.

The [trusted host example](../examples/trusted-host/README.md) shows a packaged scoped provider and client.

Hosts that own tool execution can enroll references in `submittedToolCatalogs` and submit `tools` along with
`toolCatalog`. Each tool description supplies `name`, `description`, and its `parameters` JSON Schema. Set
`discover: true` to make the definition available through `tool_search`. Hyperbot stores the submitted catalog
with the execution, binds it to the request's idempotency key, and scopes it to the authenticated host.
The submission supports up to 2 MiB. The Worker request size limit still applies to the model-facing context
and eager tool schemas. When a submitted tool uses the name `read_artifact`, that name stays bound to
the host. Hyperbot exposes its own task attachment reader as `read_hyperbot_artifact` from the start
of the run, including for files generated later by tools such as batched webpage reads. The reader
keeps the existing attachment access checks. If the host also submits `read_hyperbot_artifact`,
Hyperbot leaves both names to the host. Hosts can use a distinct name for their own reader.
When native web tools are enabled on a hosted run, Hyperbot offers its reader under
`read_artifact` even before the run has any attachments.

### Host-managed tool waits

For a trusted execution, a scoped tool provider can return `{ content: "", wait: { kind: "job", reference } }`
when its result will arrive asynchronously. A child wait uses `{ kind: "child", request }` to enqueue a fresh
host execution in the same application and subject. A child terminal result settles the parent wait automatically.
Each wait releases its queue slot and carries a deadline. Set `timeoutMs` when the default one-hour wait is unsuitable.

An enrolled scoped provider can implement `prepareHostApproval` to prepare an external approval for its writes.
That function registers an approval reference. The host owns the approval decision and the authorized work that
follows it. The provider can use the stable `ToolContext.callId` to deduplicate external dispatch.

Read the current wait from `getHostExecution(externalId).wait` or the `tool.waiting` event before reporting an external
result with `resolveHostTool(externalId, callId, { ok, content })`. The same receipt replays after reconnect or restart.
A changed response for the same call conflicts. Hyperbot rechecks continuation permissions and the tool binding
before the Worker can use a result. Resolve child waits by letting the child execution finish.

For a submitted tool, `tool.waiting` includes `requiresClaim: true`. Call `claimHostTool(externalId, callId, claimant)`
using the same application and subject as submission. This returns the validated invocation and its arguments.
Use a unique claimant for the live executor and reuse it across transport retries. Hyperbot grants the wait to one
claimant, and that claimant supplies its ID with the result. The host applies its own approvals and uses the call ID
to reconcile execution before reporting a result. Tool arguments are available through the claim response.

## Groups and handoffs

```ts
const group = await client.createGroup("Release");
const scout = await client.createBot("Scout", "Organize the facts and sources.");
const writer = await client.createBot("Writer", "Write a short briefing from the handoff.");
await client.addGroupMember(group.id, "bot", scout.id);
await client.addGroupMember(group.id, "bot", writer.id);
const dispatch = await client.postGroupMessage(group.id, {
  input: "Prepare today's briefing.",
  mentionedBotIds: [scout.id],
  handoffBotId: writer.id,
}, randomUUID());
```

Use member kind `user` for human accounts and service principals. Mention multiple bots for independent runs. For a handoff, mention the initial bot and supply one receiving bot. The child receives the instruction, summary, and specifically authorized files. The final reply is published through its own delivery receipt. Use `retryHandoff` for an eligible failed child or `retryResultDelivery` if the output already exists.

In the standard application profile, a human message without mentions runs one Bot. The router prefers the Bot whose reply was quoted, then the most recent active Bot that replied in the group, then the first Bot still in the group. A profile extension can replace this policy through `groupServices.router`. Service principals use explicit mentions to request a Bot reply.

In a human-started group chat, asking one Bot to hand the conversation to a teammate by name can also create a handoff. The active Bot's `delegate` tool lists eligible teammates from the group. The selected Bot replies under its own identity.

The handing-off Bot can send a user-visible draft through `public_reply` before its teammate replies. The handoff summary stays internal. Bots already assigned to answer the same group message are excluded from automatic delegation.

Use `replyToMessageId` to quote a message in the same conversation. Use `artifactIds` to reference files the current caller can access. A quoted message gives context without granting access to its attachments.

## Events and actions

The run owner can read execution metadata using `client.executionEvents(runId, cursor, signal)` or
`GET /v1/runs/:id/execution-events`. Use the last event ID from this stream as its next cursor.
It records state transitions, model admission and reported usage, and tool status under stable call IDs.
These events omit model inputs, tool arguments, tool results, and credentials. Existing runs retain
their state history after upgrading. Model and tool metadata is recorded for operations committed after the upgrade.

Load `conversationChat`, `conversationRunSnapshot`, `groupChat`, or `actionInbox` first. Start the matching event stream at the returned cursor. Persist the last processed event ID and pass it as the SDK cursor or HTTP `Last-Event-ID` on reconnect. Message, run, group, and inbox cursors belong to their own streams.

```ts
const inbox = await client.actionInbox();
for await (const event of client.actionEvents(inbox.eventCursor, signal)) {
  console.log(event.type);
}
```

Use `resolveAction(id, { decision: "answer", text })` to answer a question, or `{ decision: "approve" }` and `{ decision: "deny" }` for an approval. Return a desktop through the [computer lease API](computers.md#human-takeover). Tool configuration uses `listBotTools` and `setBotTool`. Tool grants and human permissions are checked again at execution.

Files remain private to eligible callers until published to a group or explicitly shared with a scoped application and user. Use `previewArtifact` for supported text, `downloadArtifact` for full bytes, and `listInputArtifacts` to enumerate available inputs.

Upload local files through `uploadArtifact(name, blob, key, groupId?)`, then pass the returned IDs as `artifactIds` when posting a message or creating a standalone run. The upload endpoint accepts raw `application/octet-stream` bytes, a URL-encoded filename in `X-Hyperbot-File-Name` and an `Idempotency-Key`. A private upload is available to its owner in the uploading application. To attach it to a group message, upload it with that group's ID. Group members gain access when the message is sent. Uploaded artifacts have a null `runId`.

Each file can be up to 8 MiB, with up to eight attachments per message or task. PNG, JPEG and WebP have inline previews and can be read by a vision-capable model at up to 1,500,000 bytes per image. The Bot can read supported UTF-8 text formats directly. Other file types remain downloadable and can be opened on the Bot's computer using the approved desktop staging tool.

The API checks the submitted attachments before starting or resuming a run. If the execution principal loses access to a required attachment, the API interrupts the run with `input_artifact_context_unavailable` before invoking the model.

See the [contracts source](../packages/contracts/src/index.ts) for payload types and the [SDK implementation](../packages/sdk/src/index.ts) for complete method signatures.
