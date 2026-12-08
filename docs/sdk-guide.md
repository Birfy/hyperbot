# TypeScript SDK guide

Use `@hyperbot/sdk` to connect a trusted application process to the Hyperbot HTTP API and server-sent event streams. This guide follows the lifecycle of a Bot from configuration to result delivery. For a first integration, run the [standalone conversation example](sdk-first-app.md). For exact parameter types, optional arguments and overloads, use the [generated method reference](sdk-reference.md) and [wire contracts](../packages/contracts/src/index.ts).

## Install the client

In a Node.js 24 project, download the SDK and its matching contracts package:

```sh
gh release download v0.0.1 --repo Birfy/hyperbot --pattern 'hyperbot-sdk-*.tgz' --pattern 'hyperbot-contracts-*.tgz'
```

Add the local dependency override to your project's `pnpm-workspace.yaml`. Merge it with existing overrides in an established workspace.

```yaml
overrides:
  "@hyperbot/contracts": "file:./hyperbot-contracts-0.0.1.tgz"
```

```sh
pnpm add ./hyperbot-sdk-0.0.1.tgz ./hyperbot-contracts-0.0.1.tgz
```

## Authenticate and inspect the deployment

Issue an [application credential](getting-started.md#browser-applications) for the application, user and scopes that need access. Store it in the application's trusted process. A browser frontend can sign in to that process with its own session. Provider keys and the Composio project key belong on the Hyperbot server.

```ts
import { HyperbotClient } from "@hyperbot/sdk";

const client = new HyperbotClient(apiUrl, appCredential);
const health = await client.health();
const user = await client.currentUser();
const capabilities = await client.capabilities();
```

Supply the third argument `{ origin }` if the registered application uses an origin allowlist. Check deployment capabilities before rendering feature controls. To determine which tools an individual Bot can use, also inspect its tool settings, active connections and grants. Execution can still require an approval for the specific request.

## Bot instructions and model selection

```ts
const bot = await client.createBot("Atlas", "Write short release notes and cite the source of each change.");
const profile = await client.getBot(bot.id);
await client.updateBot(bot.id, {
  instructions: "Group changes by user impact. Ask for the version if it is missing.",
  expectedVersion: profile.profileVersion,
});
const chat = await client.createConversation(bot.id);
```

Bot instructions customize behavior. Agent Core and the runtime supply context, tool descriptions and access checks. Use `listModels()` to find available IDs. Pass `modelId` to `updateBot` to select one or `null` to inherit the deployment default. After a version conflict, read the current profile and reconcile edits before writing. Inspect the model bound to a particular execution through its run context.

## Submit work and steer an active run

| Method | Use it when… | Result |
| --- | --- | --- |
| `sendMessage(chat.id, input, key)` | You need a text turn in a known private conversation. | One `Run` |
| `postMessage(chat.id, message, key)` | Your composer supports attachments, quotes or steering. | A `MessageDispatch` with the stored message, runs and an optional steering receipt |
| `createRun(bot.id, input, key, options?)` | Your application creates a task directly, optionally with a conversation or attachments. | One `Run` |
| `steerRun(run.id, text, key, attempt)` | The operator targets a known active attempt. | A `RunSteeringReceipt` |
| `postGroupMessage(group.id, message, key)` | A member posts to a group or requests a handoff. | A `GroupDispatch` |

Generate an idempotency key once per user action and persist it before submitting. If the response is lost, retry the same operation with the same payload and key. Generate a fresh key for a new message.

To implement Chat-style follow-ups, pass `steerIfActive: true` on a text message. The service checks the active conversation, eligibility, grants, quotes and attachments. A returned steering receipt belongs to the original run. If the response contains new runs, track those IDs instead. A `pending` receipt records submission; query `runSteering(run.id)` to check subsequent receipt by the Worker.

## Stream progress, reconnect and finish

For a command-line client, `waitForRun(run.id, onEvent, signal)` provides bounded reconnection on transient errors. For an interface that survives reloads, fetch a snapshot and then subscribe from the matching cursor:

```ts
const snapshot = await client.conversationRunSnapshot(chat.id);
renderRuns(snapshot.runs);
for await (const event of client.conversationEvents(chat.id, snapshot.eventCursor, signal)) {
  await applyEvent(event);
  saveCursor(chat.id, event.id);
}
```

Here, `renderRuns`, `applyEvent` and `saveCursor` belong to the client application. Commit each cursor after applying the event. Keep separate cursors for conversation, group and action streams. Render `run.output_changed` as a preview. On completion reconcile the bubble with durable `Run.output` using the run ID. For execution diagnostics, consult `executionEvents`, `runSummary` and `runUsage`.

| Run state | Client behavior |
| --- | --- |
| `queued`, `running` | Show progress and offer supported steering or cancellation. |
| `waiting_user` | Read `listActions(run.id)` or subscribe to `actionInbox`. Present the actual question or proposed operation. |
| `waiting_computer`, `waiting_child` | Show the pending resource or child and continue tracking the original run. |
| `succeeded` | Render the stored answer and retrieve its visible artifacts and deliveries. |
| `failed`, `interrupted`, `cancelled` | Retain the conversation and inspect the run summary before offering recovery. |

For a clarification use `resolveAction(id, { decision: "answer", text })`. For an approval submit the user's `approve` or `deny` decision. Resume observing the same run after the decision. Aborting a local `AbortSignal` stops the client wait. Use `cancelRun` with the observed attempt when the user requests a server-side stop.

## Private specialists

The `personal` and `application` profiles let the model call `spawn_agent`, `fork_agent`, `list_agents`, `send_message`, `interrupt_agent` and `wait_agent` in private chat. The `minimal` profile disables specialists and previous-session search. Operators can also disable `subagents` or `session-search` independently.

```ts
const root = await client.sendMessage(conversation.id,
  "Use a research specialist and a review specialist. Compare their findings and report gaps.",
  crypto.randomUUID());
const final = await client.waitForRun(root.id, undefined, signal);
const specialists = await client.listSubagents(root.id);
for (const child of specialists) {
  console.log(child.name, child.role, child.state);
}
console.log(final.output);
```

The model chooses whether to delegate. To observe work in progress, call `listSubagents(root.id)` when the parent reports `waiting_child`. Each record includes `id`, `name`, `role`, `mode`, `state`, `output` and `error`. Use `client.events(child.id)` for event replay, `client.steerRun(child.id, text, key)` for an instruction, or `client.cancelRun(child.id)` to stop one specialist. `runUsage(root.id)` includes child calls. Avoid adding child usage a second time.

## Memory and context

`addMemory`, `listMemories`, `updateMemory`, `deleteMemory` and `memoryHistory` manage Bot-owned notes. Supply `expectedVersion` when editing concurrently. Use `setMemoryCapture(bot.id, true)` to enable extraction for that Bot. An authorized Bot can actively recall notes with `search_bot_memory`. Group requests only receive notes eligible for the shared context.

In an owner’s private conversation `read_bot_memory` returns a current note and revision provenance. `search_sessions` looks up literal text in up to five matching turns from other private conversations for the same caller, application and Bot. `read_session_turn` accepts the returned turn ID and provides up to 4,000 characters per side. These tools require conversation history and local tools.

Use `runContext(run.id, attempt)` to inspect the selected history, compaction policy and recalled notes for an attempt. Applications providing their own history should follow the [trusted host execution contract](api.md#trusted-host-execution).

## Files and delivery

```ts
import { randomUUID } from "node:crypto";

const file = await client.uploadArtifact("brief.txt", new Blob(["Q4 priorities"], { type: "text/plain" }), randomUUID());
const message = { input: "Summarize the attached brief.", artifactIds: [file.id] };
const dispatch = await client.postMessage(chat.id, message, randomUUID());
const run = dispatch.runs[0];
if (run) {
  const done = await client.waitForRun(run.id, undefined, signal);
  if (done.state === "succeeded") console.log(done.output);
}
```

Attach the returned file ID to the intended message. Check the selected model's image-input support when sending images. To use a file referenced by an earlier message, explicitly include its authorized attachment ID. `listArtifacts(run.id)` enumerates visible results. `downloadArtifact(id)` returns a standard `Response`; use `arrayBuffer()` for binary content. If execution succeeded but delivery failed, inspect `listResultDeliveries` and retry the pending delivery using its receipt.

## Integrate additional capabilities

| Capability | Integration sequence |
| --- | --- |
| Groups and handoff | With the application profile, call `createGroup`, `addGroupMember` and `postGroupMessage`. Specify `mentionedBotIds` for direct mentions or `handoffBotId` for an intended recipient. Synchronize with `groupChat` and `groupEvents`. [Routing rules](api.md#groups-and-handoffs) |
| Connected apps | Use `connectorToolkits` to find a toolkit and `connectToolkit` to obtain an authorization link. After the user connects, check `connectionLinkStatus`, inspect `listConnectionTools` and use `grantConnection` for the Bot. The host checks account, tool and group scope. [Connector setup](automation.md) |
| Schedules and webhooks | Select a permitted `automationDestinations` entry. Use `createSchedule` or `createWebhook`, then query `scheduleHistory` or `webhookHistory`. Specify the local time and IANA time zone for schedules. [Automation guide](automation.md) |
| Persistent Computer | Check `botComputer` and call `wakeComputer` when needed. Use `computerFrame` to observe it. Use a short-lived lease from `takeOverComputer` for input, then `returnComputer` to resume the pending run. [Computer guide](computers.md) |
| Host-owned execution | Submit the versioned task with `submitHostExecution` and observe `hostExecutionEvents`. For host-owned tools, claim the request with `claimHostTool` and complete it with `resolveHostTool`. Retain the original execution ID and expected attempt on retry. [Host example](../examples/trusted-host/README.md) |

## Handle failures

```ts
import { HyperbotHttpError } from "@hyperbot/sdk";

try {
  await client.getRun(runId);
} catch (error) {
  if (error instanceof HyperbotHttpError) {
    console.error(error.status, error.code, error.feature);
  } else {
    throw error;
  }
}
```

Branch on the stable error code when handling revoked access, an unavailable feature or a stale version. Network failures and local cancellation can surface as other exceptions. If a write's outcome is unknown, reconcile it using its original key or saved run ID. See [Errors and recovery](errors.md) for deployment, tool and delivery failures. The [first application tutorial](sdk-first-app.md) includes complete client initialization and a working completion check.
