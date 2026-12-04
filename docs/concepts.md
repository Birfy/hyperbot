# Core concepts

A Bot can answer a message, pause for authorization, generate a file and deliver it after the browser has closed. Each stage has its own identity and a durable record. An application can reconstruct the experience by querying these records.

| Object | What it identifies | When to reuse it |
| --- | --- | --- |
| Bot | Instructions, model selection, scoped memory, tool grants and a logical Computer | Across conversations about different tasks |
| Conversation | A private message history associated with a Bot | For follow-ups, quoted messages and files belonging to the current discussion |
| Group | A shared conversation with explicit human and Bot members | For group-visible messages, routed replies and handoffs |
| Run | One unit of execution with input, events and a result | After a disconnect, approval or desktop handback |
| Attempt | One execution attempt of a run | With commands acting on the currently observed execution |
| Action | A durable request for a decision, clarification or human intervention | To resolve the exact pending request from an authorized client |
| Artifact | Stored bytes with ownership, sharing and delivery metadata | By ID when attaching, referencing or downloading files |
| Event cursor | A position in one event stream | On reconnect to that same stream |
| Idempotency key | The identity of one user submission or supported mutation | When retrying that operation with its original payload |

## Follow one message

1. A client submits a message to a conversation. Save the returned message and run identifiers. For eligible follow-up text, the client can request steering and receive a receipt for the active run.
2. The execution plugin prepares the authorized context and calls the Worker. Agent Core can invoke tools, search Bot memory or pause for input. A user decision resumes the pending work.
3. The client can display progress from the event stream. On reconnect, fetch a conversation snapshot and continue from its cursor. Keep terminal output associated with the run that produced it.
4. Generated artifacts have independent access and delivery records. If publishing a saved result fails, inspect the delivery record before requesting another execution.

## What persists

Conversation history supplies the immediate context of a discussion. Agent Core can compact earlier turns to fit the model's input budget. Bot memory stores selected facts or preferences across conversations and applies visibility rules when recalling them. An application can inspect a run's selected context and separately manage versioned Bot notes. See the [SDK guide](sdk-guide.md#memory-and-context).

A Bot's Computer has its own persistent desktop environment when a backend is configured. The calculation Sandbox runs isolated commands using explicitly supplied inputs and outputs. A downloaded desktop file becomes a chat attachment through artifact export and delivery. See [Computers](computers.md) and [Sandbox](sandbox.md).

## Choose an integration boundary

Use the [TypeScript SDK](sdk-guide.md) for a remote application, the [HTTP API](api.md) for a client in another language, and the [embedded platform](architecture.md) for a trusted Node.js host assembling plugins in process. An application that owns its history and tools can use the [host execution contract](api.md#trusted-host-execution). The reference apps demonstrate these interfaces; the server can run on its own.
