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
| [`@hyperbot/core`](../packages/core) | Provider interfaces and shared Bot policies |
| [`@hyperbot/group-routing`](../packages/group-routing) | Choose which eligible group member handles an incoming message |
| [`@hyperbot/group-team`](../packages/group-team) | Select and coordinate a team plan for group work |
| [`@hyperbot/computer-shell`](../packages/computer-shell) | Opt-in command execution on a Bot's persistent Computer |
| [`@hyperbot/sandbox`](../packages/sandbox) | Offline computation and file output in Docker |
| [`@hyperbot/web-search`](../packages/web-search) | Configurable DSH web search and public evidence retrieval |
| [`@hyperbot/pptx`](../packages/pptx) | Generate, validate and deliver editable slide decks |
| [`@hyperbot/local-app`](../packages/local-app) | Shared local-app sessions, credentials and proxy helpers |
| [apps/server](../apps/server/src) | Public API, desktop, and maintenance launchers |
| [`@hyperbot/contracts`](../packages/contracts) | Shared public types and the worker contract |
| [`@hyperbot/sdk`](../packages/sdk) | HTTP and resumable event-stream client |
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

The TypeScript history budget applies before the run and estimates input size from the encoded bytes of retained history. Within an active run, the optional `nativeWindowPlugin` gives PersistentAgent its own model-window limit for long tool sequences. The Worker manages rollover and stores the native checkpoint through the host's window port. PersistentAgent refuses ContextEngine offloaders, so Hyperbot maps host `effect: "read"` tools (and helpers such as `read_tool_result`) onto PA-11's read-only retention classifier and can stub oversized read results at the pre-model boundary before a capacity rollover. [Window plugin configuration](extensions.md)

Each bot has a separate memory store. Private memories apply to the owner's private chats. Shared memories can be recalled by eligible group or shared-bot tasks. The host selects eligible notes and promotes pinned entries. Agent Core ranks the remaining notes and their tags in memory with BM25. Selected notes travel with the current request as background data, following OpenMausBot's per-turn recall pattern. The current explicit request takes precedence over a remembered preference. Continuations recheck required memories and attachment access before running. Native compaction and background preference extraction use the model recorded on the source run. [OpenMausBot recall design](https://github.com/milind-soni/OpenMausBot/blob/main/docs/memory.md#recall-before-each-turn)

In private and group conversations the `bot-memory-search` plugin offers the read-only `search_bot_memory({query, limit?})` tool. It searches this Bot’s visible notes across conversations, including older entries outside the automatic recall window. A local scan shortlists up to 128 lexical matches from text and tags, then the active recall provider ranks them without a pin bonus. Search returns the current ID, version and text of up to five matches (three by default). Group and team runs can read only the receiving Bot’s shared notes. The search uses the existing store and recall providers and needs no additional credentials. The cross-conversation acceptance case saves a unique value in one chat and requires a successful tool call and use of that value in a fresh chat. [DSH memory acceptance pattern](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/user/guide/mcp-memory.md)

When an owner opts into automatic preference capture, Agent Core checks a bounded set of that Bot's private notes for semantic duplicates and conflicts. A clear conflict can revise one previously auto-captured note in place. The store records the source run and checks the previous version before writing. Notes edited or pinned by a person, shared notes, and manually approved proposals are protected from automatic revision. New notes and revisions retain the owner's original wording.

### Native memory rail evaluation

The openJiuwen 0.1.21 ReAct `MemoryRail` was evaluated with the real rail callbacks and a recording in-memory backend. Two rail instances with the same user and distinct scope IDs requested separate recall results. On the resume path the rail skipped a fresh lookup. After a successful answer, it submitted the original request and assistant output to a background `LongTermMemory.add_messages` call even with its long-term memory features disabled. The probe stopped at that backend call.

Hyperbot keeps the native extraction, conflict checking, and ranking components behind its memory ports. The host checks a Bot's capture setting, filters the source to grounded user preferences, applies writes through version checks, and revalidates the selected note IDs before resuming a task. A future rail adapter needs to preserve those checks and the source-run links when reading or writing through the host.

## Execution and recovery

Jiuwen Agent Core PersistentAgent runs every Bot task. It keeps a stable session for each conversation and Bot, with a checkpoint per execution. Desktop tools return accessibility text, browser structure and screenshots. Image-capable models see tool images in their next model call. The host stores image data for the duration of the run so a paused task can resume after a restart.

The `@hyperbot/agent-core` worker starts and resumes tasks through the PersistentAgent API. In openJiuwen 0.1.21, PersistentAgent builds a DeepAgent, which uses ReActAgent internally for the model and tool loop. Engine selection stays inside Agent Core. [PersistentAgent factory](https://github.com/openJiuwen-ai/agent-core/blob/v0.1.21/openjiuwen/harness/persistent_agent/factory.py#L53) · [DeepAgent engine construction](https://github.com/openJiuwen-ai/agent-core/blob/v0.1.21/openjiuwen/harness/deep_agent.py#L1309)

Agent Core applies its first-token and idle-token timeouts to model streams. Reasoning, answer text and tool call fragments count as model progress. The host refreshes its transport idle timer when it receives data from the worker. During quiet steps, the worker sends a negotiated NDJSON heartbeat every ten seconds. These heartbeats only refresh the transport timer.

The Worker uses Agent Core's native abort for active model execution. A user cancellation immediately removes ordinary tool and model access. The execution's lease can still commit its cancelled checkpoint and final event while the Worker shuts down. The Worker falls back to cancelling its Python task when native abort cannot finish within its deadline.

The Agent Core state channel binds an ephemeral port on `127.0.0.1`. The Worker receives a short-lived grant for the active execution or model budget. The queue drains before the listener closes, and a resumed execution receives a fresh grant.

The SwarmChat AI colleague execution driver uses the same openJiuwen PersistentAgent APIs for execution and permission resumption. [JiuwenSwarm execution driver](https://github.com/openJiuwen-ai/jiuwenswarm/blob/4680e5914c5ecef743a13202af57d5985f9e2a26/jiuwenswarm/server/jiuwenmate/execution_driver.py#L89)

Queued jobs keep their IDs after restart. The server resumes a dispatched attempt when it has a committed result or a compatible checkpoint. If the API restarts during a stream and the attempt has neither, the server records the interruption, clears the preview, and keeps both events available to the SDK from its prior cursor. After committing that state, startup asks the Worker to cancel the original execution ID. A process-local continuation becomes unavailable when its worker exits. A write or desktop operation with an unknown result is recorded for verification. Inspect the external result before taking another action.

`runSummary` exposes an interrupted external write as `tool_outcome_unknown` with failure stage `tool`. Chat displays that the tool outcome needs verification. The original owner can replay an identical approval and recover its receipt. A completed run can also have pending group delivery receipts. The owner can retry those receipts after restart, and duplicate requests return the same published result. The SDK's live run feed exposes the updated delivery status. [Interrupted write test](../tests/persistent-agent.test.mjs) · [Concurrent approval and delivery test](../tests/handoff.test.mjs)

SQLite stores metadata, leases, messages, and events. Artifacts use separate byte storage with a digest. A desktop profile is stored in its own volume. See [operations](operations.md) for backups and [extensions](extensions.md) for alternative providers.

Recovery checks in PR CI open a v1 database with the current SDK, replay its persisted run and event cursor, and check access from a separate application. The storage migration tests restore a paused task into a profile with new memory and artifact providers and complete its original approval. When a replacement changes a tool contract or identity, the saved approval closes with `continuation_unavailable`. [Legacy data replay](../tests/headless.test.mjs) · [Storage migration](../tests/storage-migration.test.mjs) · [Provider compatibility](../tests/server-extension.test.mjs)

### Agent Core boundary checks

| Area | Runtime boundary and evidence |
| --- | --- |
| Execution and rollover | The Worker runs native streaming, suspension, continuation, and cancellation. The host checks permissions and records checkpoints, tool receipts, and terminal state. The opt-in `nativeWindowPlugin` test checks the archived window and counts actual tool invocations across the rollover. [Execution tests](../tests/persistent-agent.test.mjs) |
| Model, context, and budget | The host binds the model and authorized history. The Worker runs `FullCompactProcessor` under a scoped budget grant. The API stores summary source IDs and can use exact recent turns when the helper is denied. The regression checks that a blocked helper makes zero provider calls while the task still answers. [Context](../tests/context.test.mjs), [model selection](../tests/bot-profiles.test.mjs), and [usage](../tests/usage.test.mjs) |
| Memory | Per-Bot recall, provenance, opt-in capture, conflict updates, deletion, and revocation are exercised through the API. In-flight continuations recheck their selected memory before sending another prompt. [Memory tests](../tests/memory.test.mjs) |
| Scoped capabilities | Agent Core loads Skills, runs hooks, invokes MCP, accepts steering, and parses attachments through profile-selected services. Tests exercise Bot and application grants, approval and lifecycle checks, and authorized PDF, DOCX, and XLSX contents with real Worker processes. [Skills](../tests/skills.test.mjs), [hooks](../tests/run-hooks.test.mjs), [MCP](../tests/mcp.test.mjs), [steering](../tests/steering.test.mjs), and [attachments](../tests/attachment-reader.test.mjs) |

Required PR CI publishes the deterministic cases as `base-test-results`. The separate [official DeepSeek workflow](../.github/workflows/deepseek.yml) verifies native compaction, memory capture and recall, budget limits, and granted tools against `deepseek-flash` when configured.

Standalone private greetings under adaptive reply pacing use the two most recent eligible pinned notes and bypass Worker ranking. Messages with an attachment, quotation, group, automation trigger or a substantive follow-up use normal context preparation. The headless benchmark records submit-to-first-SDK-delta distributions for greetings and follow-ups at 0, 1,000 and 10,000 saved notes.
