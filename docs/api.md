# HTTP API and TypeScript SDK

The API uses `/v1` paths. Pass `Authorization: Bearer <credential>` and send `Content-Type: application/json` for JSON requests. An application with allowed origins also sends a matching `Origin` header. Use `GET /v1/capabilities` to discover the server features and tools available to the credential.

Use the [installation guide](getting-started.md#browser-applications) to issue a scoped credential. Application credentials stay on the server. Reference clients give browsers a separate session.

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

From a checkout, import from `./packages/sdk/dist/index.js` after building. In a downstream application, install the SDK and contracts archives produced by the candidate workflow. The SDK imports `@hyperbot/contracts` from its own package dependency.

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
| Memory | `GET/POST /v1/bots/:id/memories`, `PATCH /v1/bots/:id/memories/:memoryId` | `addMemory`, `listMemories`, `updateMemory`, `memoryHistory`, `deleteMemory` |
| Automatic Bot memory | `GET/PUT /v1/bots/:id/memory-capture` | `memoryCapture`, `setMemoryCapture` |
| Actions | `GET /v1/actions/inbox`, `POST /v1/actions/:id/resolve` | `listActions`, `actionInbox`, `resolveAction` |
| Files and delivery | `POST /v1/artifacts/uploads`, `GET /v1/artifacts/:id/image`, `/download`, `GET /v1/runs/:id/artifacts`, `/deliveries` | `uploadArtifact`, `artifactImage`, `downloadArtifact`, `listArtifacts`, `publishArtifact`, `retryResultDelivery` |

Use `Idempotency-Key` for task submissions and mutations that support replay. Reuse the key with the same logical payload if a response is lost. A changed payload for the same key may return `409`. On `503 capability_unavailable`, check the returned feature ID. Stale attempt-sensitive requests return either the current run or `409 run_attempt_changed`, depending on the operation.

### Bot models

`client.listModels()` returns the deployment default and selectable model IDs with their image capability. Model choices come from the configured worker provider and can be curated by a server extension. Providers without a working `/models` listing still offer the configured default. Discovered alternatives use text capabilities until the catalog explicitly declares image support.

An owner can call `client.updateBot(botId, { modelId, expectedVersion })`. Pass `null` to inherit the Worker default. The model choice is part of the Bot profile revision recorded at enqueue. An inheriting run records the Worker default when it first prepares execution. Attempts and supported continuations keep the recorded selection. Inspect the resolved model using `client.runContext(runId)` after context preparation.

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
