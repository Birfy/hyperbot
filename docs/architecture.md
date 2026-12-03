# Architecture

Hyperbot is a TypeScript application runtime with a Python agent worker. An application can embed its execution queue or use the versioned HTTP API through the TypeScript SDK. The worker and a separately deployed desktop host use private protocols.

The composition model follows the [development goal](development-goal.md). `@hyperbot/runtime` is the base composition package. Feature plugins live in independently buildable `@hyperbot/*` workspace packages. Applications choose providers through profiles and start the selected transport. SQLite-backed conversation, approval, and Agent session providers participate in the host transaction. The HTTP plugin exposes the API and event streams.

```mermaid
flowchart TB
  subgraph Clients
    CLI["Personal CLI"]
    Chat["Chat reference app"]
    Task["Task workbench"]
    App["Custom application"]
  end
  Clients <-->|"HTTP and resumable SSE"| API["Optional application API"]
  Sources["Clock · signed webhook · Composio"] --> Execution["Execution and tool plugins"]
  API <--> Execution
  Execution <--> DB[("SQLite · durable state and event cursors")]
  Execution -->|"Loopback execution protocol"| Worker["Python · openJiuwen Agent Core"]
  Worker -->|"Scoped checkpoint and usage callbacks"| Channel["Private Agent Core state channel"]
  Channel <--> DB
  Execution --> Artifacts[("Artifact storage")]
  Execution --> Desktop["Desktop host · per-bot Linux desktops"]
  Execution --> Connectors["Composio or custom transport"]
  Worker --> Model["OpenAI-compatible model"]
```

| Location | Responsibility |
| --- | --- |
| [`@hyperbot/runtime`](../packages/runtime) | Plugin dependency resolution, activation, and lifecycle cleanup |
| [`@hyperbot/agent-core`](../packages/agent-core) | Agent Core transport, model and context providers, execution protocol, and Python worker |
| [`@hyperbot/mcp`](../packages/mcp) | MCP tools and text resources over Streamable HTTP, SSE, and local stdio, with host grants and approvals |
| [`@hyperbot/hooks`](../packages/hooks) | Scoped, declarative Agent Core run hooks and tool restrictions |
| [`@hyperbot/usage`](../packages/usage) | Optional model-call and reported-token policies for the Agent Core budget port |
| [`@hyperbot/steering`](../packages/steering) | Scoped in-flight instruction policy and Agent Core queue delivery |
| [`@hyperbot/skills`](../packages/skills) | Grant-scoped reading of operator-curated Skills using Agent Core |
| [`@hyperbot/automation`](../packages/automation) | Schedule polling and Webhook verification |
| [`@hyperbot/computer-protocol`](../packages/computer-protocol) | Shared desktop input, frame and wire validation |
| [`@hyperbot/computer`](../packages/computer) | Optional desktop host and Docker and socket adapters |
| [`@hyperbot/composio`](../packages/composio) | Composio account-bound transport and trigger adapter |
| [`@hyperbot/persistence`](../packages/persistence) | Public runtime store contract and the bundled SQLite provider, migrations, and backups |
| [`@hyperbot/events`](../packages/events) | Profile-selected event notifications and subscription deadlines |
| [`@hyperbot/execution`](../packages/execution) | Queue, context preparation, tool registry, and the private Agent Core state channel |
| [`@hyperbot/platform`](../packages/platform) | Profile assembly and the embeddable TypeScript application entry point |
| [`@hyperbot/http`](../packages/http) | HTTP and SSE transport, request authorization, and capability routes |
| [apps/server](../apps/server/src) | Public API, desktop, and maintenance launchers |
| [packages/contracts](../packages/contracts/src) | Shared public types and the worker contract |
| [packages/sdk](../packages/sdk/src) | HTTP and resumable event-stream client |
| [packages/core](../packages/core/src) | Extension interfaces and default context policies |
| [packages/local-app](../packages/local-app/src) | Reference-app sessions, API proxy, and shared browser components |
| [apps/chat](../apps/chat) and [examples/task-app](../examples/task-app) | Optional local interfaces |
| [apps/computer-image](../apps/computer-image) | Linux desktop image and browser-control bridge |

## Embed the standard runtime

Start the Python Worker, then open the profile in your TypeScript application. The embedded entry point defaults to the single-user `personal` profile and accepts the same named profiles and local JSON profile files as the server.

```ts
import { openHyperbot } from "@hyperbot/platform";

const platform = await openHyperbot({
  database: "./data/hyperbot.sqlite",
  worker: { url: "http://127.0.0.1:8702", token: workerToken },
});

try {
  await runApplication(platform);
} finally {
  await platform.close();
}
```

The profile starts execution, scheduled work, and Bot memory capture where enabled. The embedding is trusted code and owns the authorization boundary for its users. Use the HTTP adapter and SDK for clients outside the host process.

Deploy `@hyperbot/platform` with `pnpm --filter @hyperbot/platform --prod --no-optional deploy --legacy DESTINATION` and select the `minimal` profile to omit the task sandbox, desktop host, Composio SDK, public HTTP API, and reference applications from an embedded installation. The Python Agent Core Worker remains required. Include the corresponding optional package to enable the built-in sandbox, desktop or Composio integration.

## Run lifecycle

1. An authorized client or trigger submits a task. The API records its identity, destination, input, bot profile version, and idempotency key before it schedules execution.
2. The dispatcher claims an execution lease, selects the model from the Bot profile revision or Worker default, and binds it to the run. It selects the permitted history, memory, and attachments at the run's cutoff and records the context policy version.
3. The worker streams output and requests tools. The server checks tool schema, scope, version, and approval requirements. It persists events and results for clients to replay.
4. A question, approval, or takeover can pause the run. A desktop operation can wait for capacity without holding an execution slot. A group handoff creates a child run under the receiving bot's identity.
5. The API settles the run and maintains separate receipts for result and artifact delivery. A failed delivery can be retried with the original output.

A fresh enqueue has attempt `0`. Eligible retries retain the run ID and create a new attempt. A client can bind cancellation, retry, or a run-specific takeover to the attempt it displayed.

## Context and memory

Private chats pass authorized turns from that conversation. Group history stops at the triggering message. Explicit quotes can add an older message. Standalone tasks have an independent context. When older history needs compaction, the default strategy invokes Agent Core's `ContextEngine` with `FullCompactProcessor`. The API validates sources, stores the resulting summary alongside exact recent turns, and can carry the summary between private runs. An extension can replace the host context policy. Run context records the selected policy, budget, and references.

Each bot has a separate memory store. Private memories apply to the owner's private chats. Shared memories can be recalled by eligible group or shared-bot tasks. The host selects eligible notes and promotes pinned entries. Agent Core ranks the remaining notes and their tags in memory with BM25. Selected notes travel with the current request as background data, following OpenMausBot's per-turn recall pattern. The current explicit request takes precedence over a remembered preference. Continuations recheck required memories and attachment access before running. Native compaction and background preference extraction use the model recorded on the source run. [OpenMausBot recall design](https://github.com/milind-soni/OpenMausBot/blob/main/docs/memory.md#recall-before-each-turn)

When an owner opts into automatic preference capture, Agent Core checks a bounded set of that Bot's private notes for semantic duplicates and conflicts. A clear conflict can revise one previously auto-captured note in place. The store records the source run and checks the previous version before writing. Notes edited or pinned by a person, shared notes, and manually approved proposals are protected from automatic revision. New notes and revisions retain the owner's original wording.

## Execution and recovery

Jiuwen Agent Core PersistentAgent runs every Bot task. It keeps a stable session for each conversation and Bot, with a checkpoint per execution. Desktop tools return accessibility text, browser structure and screenshots. Image-capable models see tool images in their next model call. The host stores image data for the duration of the run so a paused task can resume after a restart.

The `@hyperbot/agent-core` worker starts and resumes tasks through the PersistentAgent API. In openJiuwen 0.1.21, PersistentAgent builds a DeepAgent, which uses ReActAgent internally for the model and tool loop. Engine selection stays inside Agent Core. [PersistentAgent factory](https://github.com/openJiuwen-ai/agent-core/blob/v0.1.21/openjiuwen/harness/persistent_agent/factory.py#L53) · [DeepAgent engine construction](https://github.com/openJiuwen-ai/agent-core/blob/v0.1.21/openjiuwen/harness/deep_agent.py#L1309)

Agent Core applies its first-token and idle-token timeouts to model streams. Reasoning, answer text and tool call fragments count as model progress. The host refreshes its transport idle timer when it receives data from the worker. During quiet steps, the worker sends a negotiated NDJSON heartbeat every ten seconds. These heartbeats only refresh the transport timer.

The Worker uses Agent Core's native abort for active model execution. A user cancellation immediately removes ordinary tool and model access. The execution's lease can still commit its cancelled checkpoint and final event while the Worker shuts down. The Worker falls back to cancelling its Python task when native abort cannot finish within its deadline.

The Agent Core state channel binds an ephemeral port on `127.0.0.1`. The Worker receives a short-lived grant for the active execution or model budget. The queue drains before the listener closes, and a resumed execution receives a fresh grant.

The SwarmChat AI colleague execution driver uses the same openJiuwen PersistentAgent APIs for execution and permission resumption. [JiuwenSwarm execution driver](https://github.com/openJiuwen-ai/jiuwenswarm/blob/4680e5914c5ecef743a13202af57d5985f9e2a26/jiuwenswarm/server/jiuwenmate/execution_driver.py#L89)

Queued jobs keep their IDs after restart. The server resumes a dispatched attempt when it has a committed result or a compatible checkpoint. If the API restarts during a stream and the attempt has neither, the server records the interruption, clears the preview, and keeps both events available to the SDK from its prior cursor. After committing that state, startup asks the Worker to cancel the original execution ID. A process-local continuation becomes unavailable when its worker exits. A write or desktop operation with an unknown result is recorded for verification. Inspect the external result before taking another action.

SQLite stores metadata, leases, messages, and events. Artifacts use separate byte storage with a digest. A desktop profile is stored in its own volume. See [operations](operations.md) for backups and [extensions](extensions.md) for alternative providers.
