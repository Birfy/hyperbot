# Build a conversation in a standalone Node application

Use Node.js 24. Install the two [release archives](releases/v0.0.2.md) for `@hyperbot/sdk` and `@hyperbot/contracts` in your project using the [pnpm example](../examples/trusted-host/README.md). Start a Hyperbot server with the personal or application profile. Set `HYPERBOT_API_URL` to its address and `HYPERBOT_APP_TOKEN` to a server-side application credential with the `bots` scope. The [credential setup](getting-started.md#browser-applications) shows how to issue one.

Save the following as `first-chat.mjs` and run `node first-chat.mjs`. It creates a Bot, writes an owner-authorized preference, sends a message and confirms that the finished reply belongs to the original conversation.

```js
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HyperbotClient } from "@hyperbot/sdk";

const { HYPERBOT_API_URL, HYPERBOT_APP_TOKEN } = process.env;
assert(HYPERBOT_API_URL && HYPERBOT_APP_TOKEN, "Set the API URL and application credential");
const client = new HyperbotClient(HYPERBOT_API_URL, HYPERBOT_APP_TOKEN);
const bot = await client.createBot("Release assistant", "Answer in one concise sentence.");
const chat = await client.createConversation(bot.id);
await client.addMemory(bot.id, "Use the label Kestrel for my release notes.", { pinned: true });
const run = await client.sendMessage(chat.id, "Which label should I use for release notes?", randomUUID());
const done = await client.waitForRun(run.id, undefined, AbortSignal.timeout(90_000));
assert.equal(done.state, "succeeded", done.error ?? done.state);
assert(done.output);
const snapshot = await client.conversationRunSnapshot(chat.id);
assert(snapshot.runs.some(item => item.id === done.id && item.output === done.output));
console.log(done.output);
```

The timeout above bounds this client's wait. The server maintains the run. Persist the Bot, conversation, run and request IDs when adding this flow to your application. Reuse the same idempotency key for retries of one user submission. Start another conversation for the same Bot to keep its granted memory and begin a new chat history.

## Extend this flow

| User interaction | SDK behavior |
| --- | --- |
| Change the Bot instructions or model | Read `getBot` and call `updateBot` with `instructions` or `modelId` and the current `expectedVersion`. The current Bot profile records a new revision. |
| Show live work and recover after disconnect | Subscribe to `events(run.id, cursor, signal)`. Persist the last consumed event ID, reload the conversation snapshot on reconnect and deduplicate by run and event ID. |
| Clarify, approve or stop | Read `listActions(run.id)`. Pass the user's answer or decision to `resolveAction` and continue following the same run. Use `cancelRun` for an explicit stop. |
| Redirect ongoing work | `steerRun(run.id, text, key, expectedAttempt)` returns a steering receipt for an authorized attempt. The [steering guide](extensions.md#in-flight-instructions) describes delivery and recovery. |
| Read or generate a file | `uploadArtifact(name, blob, key)` returns a file ID. Pass it in `postMessage(chat.id, { input, artifactIds: [file.id] }, key)`. Read the run's artifacts and use `downloadArtifact(id)` for the bytes. |
| Manage saved preferences | Use `listMemories`, `updateMemory` and `deleteMemory`. Opt in to automatic extraction with `setMemoryCapture(bot.id, true)`. Shared tasks receive only eligible shared notes. |
| Embed another product's conversation history | Use the [trusted host example](../examples/trusted-host/README.md) to submit a versioned context, route and granted tool catalog. |
