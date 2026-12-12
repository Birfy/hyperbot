# Server extensions

Build against `@hyperbot/core` and `@hyperbot/runtime`. A default export implements `ServerExtensionV1` with `apiVersion: 1`, a stable `id`, a `version`, and a `plugins` array. List the module in a JSON profile and launch with `HYPERBOT_PROFILE=./profile.json pnpm start`.

Load only modules supplied by the deployment operator. They execute inside the server process. Each singleton port has one owner. Multiple custom tool providers can coexist when their tool names are distinct.

Release candidates publish `typescript-server-extensions` with server-side package tarballs and `typescript-sdk` with the SDK and shared contracts. Use packages from the same candidate and resolve their `@hyperbot/*` dependencies against that set of tarballs. The headless candidate also includes the Python Worker. The [package bundle check](../tests/release/package-bundle.test.mjs) installs the archives outside the workspace and verifies exports, declarations, and supporting files. The [headless release check](../tests/release/headless.test.mjs) compiles and packs a third-party module, installs it in a separate consumer, then loads its installed entry point through the profile.

## Profiles

Set `HYPERBOT_PROFILE` to `personal`, `application`, `minimal`, or a local JSON filename. The shared profile loader defaults to `personal` with private conversations. Select `application` for group chat and shared workspaces. `minimal` provides private chat and direct runs with Agent Core, model selection, context, Bot memory, files, and local tools. It omits Computer execution and connected apps, and disables groups, schedules, and webhooks. Persisted Bot computer IDs and integration records stay in the data directory.

A minimal embedding installs the `@hyperbot/platform` archive and its required dependencies with `--no-optional`. Start the Python Worker separately and select `minimal` when opening the platform. The package check creates a Bot, conversation and memory in that installation, then reopens the same database with `application` from the full archives and continues the conversation.

```json
{
  "base": "application",
  "extensions": ["./plugins/example.mjs"],
  "disableFeatures": ["webhooks"]
}
```

Resolve extension paths relative to the profile file. The same profile can be used by the API, migration command, and backup and restore commands. Disable a feature to omit its known provider services. When the API uses a dedicated desktop socket, configure the local backend on the desktop host's profile and retain the socket adapter in the API profile.

## Tool discovery and memory references

A tool definition may specify `discovery: "deferred"` to expose its schema after the Agent Core `tool_search` selects it. Use `"eager"` for a tool needed on the first turn. Omitting the field or selecting `"auto"` uses the built-in policy for app catalogs and Computer Shell. Execution grants, schema checks and approvals apply to all three modes.

Tools that reveal saved Bot notes return `memoryReferences: [{ id, version, text }]` alongside `content`. Include each note shown to the model, with the displayed text from the same authorized revision. The host persists the references with the tool result and rechecks them before continuing. A replacement for `search_bot_memory` may also use the existing JSON `matches` envelope. A tool with custom formatting supplies explicit references, including an empty array for zero matches.

## Replace a plugin

With Bot memory enabled, `bot-memory-search` provides `toolServices.memorySearch`. Replace this scoped tool provider to change the chat search interface, or replace `agentServices.memoryRecall` to change the ranking used by both automatic recall and active search. Storage adapters may implement `iterateMemories(botId, visibility)` to stream candidates.

Core profiles load `agent-core`, `agent-native-services`, `agent-context`, `agent-models`, `bot-memory-recall`, and `bot-memory-capture`. Profiles with the corresponding features enabled also load `bot-computer`, `connector-composio`, `automation-schedule`, and `automation-webhook`. Include a `plugins` array in a `ServerExtensionV1` module to replace one by ID or add a plugin. Declared service dependencies determine startup order. Declare an optional dependency in `optional` and read it using `host.get(service)`. The provider starts first when installed. `onDispose` registers cleanup for shutdown and failed startup. A replacement supplies the same services to existing consumers. Computer and connector plugins provide `platformServices.computerBackend` and `platformServices.connectorTransport`. Increment their plugin version when the provider changes. The service host includes the plugin identity in the durable compatibility binding for these external providers.

```ts
import { agentServices, RollingSummary, type ServerExtensionV1 } from "@hyperbot/core";

export default {
  apiVersion: 1,
  id: "app-agent-profile",
  version: "1",
  plugins: [{
    id: "agent-context",
    version: "1",
    requires: [agentServices.runtime],
    provides: [agentServices.context],
    activate(host) {
      const runtime = host.require(agentServices.runtime);
      host.provide(agentServices.context, new RollingSummary(runtime.compactContext.bind(runtime), "app-history", "1"));
    },
  }],
} satisfies ServerExtensionV1;
```

Declare new services with `pluginService<T>(id)` from `@hyperbot/runtime`. Import capability helpers from the owning `@hyperbot/*` package. See [the development goal](development-goal.md) for the remaining migrations and verification requirements.

### Native execution windows

Add `nativeWindowPlugin` from `@hyperbot/agent-core` to a profile extension to let PersistentAgent manage the active context during a long run. Set the window size to the context capacity of the models used by that profile. The plugin records the selected size in the execution snapshot so a waiting run can resume with the same configuration.

`agent-core-reply-pacing` enables adaptive replies for DeepSeek V4 chats. Short requests use thinking off. Standalone greetings in private chats select a small recent history window so they can answer without waiting for context compaction. Longer requests may show a model-written opening while PersistentAgent works with thinking enabled. The opening uses the run's model budget and expires when the answer starts or the turn ends. A profile can replace the `replyPacing` service from `@hyperbot/agent-core` with `"off"`.

```js
import { nativeWindowPlugin } from "@hyperbot/agent-core";

export default {
  apiVersion: 1,
  id: "long-running-bots",
  version: "1",
  plugins: [nativeWindowPlugin(65_536)],
};
```

Agent Core checks the prompt at safe tool boundaries and can archive an old window when the request goes over 80% of capacity. It preserves required context and can stop if that context cannot fit a replacement window. The installed version classifies unknown tool names conservatively, so it can retain their results as evidence. The pre-run history compressor still prepares authorized history for each new run. The built-in profiles leave execution-window management off until a profile includes the plugin.

### Evidence finalization

Use `nativeFinalizationPlugin` on research profiles to let Agent Core make one tool-free answer call when its execution reaches the iteration limit. Agent Core can summarize the evidence collected so far and say which checks remain incomplete. The policy is stored in the run's native snapshot and applies after a tool continuation. Tool authorization, wall-clock deadlines, and model usage budgets still apply.

`examples/web-research-finalization-plugin.mjs` combines this policy with native webpage reading. Use the ordinary `web-research-plugin.mjs` profile for a paired comparison.

### Access and group providers

Add a plugin in the profile for each service you supply. Use the exported `accessServices` and `groupServices` keys from `@hyperbot/core`. Give each provider its own plugin ID so feature selection can omit it independently.

| Service | Provider responsibility |
| --- | --- |
| `accessServices.identity`, `accessServices.authorization` | Map presented identity to an active registered credential and narrow effective scopes. The host checks revocation, origins, resources, and membership. |
| `groupServices.router`, `groupServices.handoff` | Select eligible Bots and constrain the recipient of a handoff. The host verifies group membership and reuses stored dispatch decisions on repeated delivery. |
| `groupServices.publisher` | Publish through the transaction's group-write callback. Give the publisher a stable ID and version so durable receipts can bind and retry delivery. |

### Automation providers

`automation-schedule` provides `automationServices.schedulePoller`. Its `due(now, signal)` method may query an application scheduler asynchronously and return Hyperbot schedule IDs. Use `automationServices.scheduleCandidates` to query the built-in due IDs. Polls are serialized. Each poll receives an abort signal with a five-second deadline and shutdown cancellation. The host considers at most 100 unique candidates from the first 1,000 entries and validates timing, rule state, ownership, destination, and idempotency when enqueueing.

`automation-webhook` provides `automationServices.webhookIngress`. It can delegate to `automationServices.nativeWebhookIngress` for built-in HMAC and Bearer verification. The host enforces request liveness, current rule and credential checks, payload mapping, and event deduplication. Both providers ship in `@hyperbot/automation` and are replaced through the `plugins` array.

### Transaction-bound state providers

Import `persistenceServices` from `@hyperbot/persistence/ports` to declare dependencies on host storage without loading SQLite. The package root also exports the same service identifiers for existing plugins.

`@hyperbot/persistence` exports `stateServices.conversation`, `stateServices.approvals`, and `stateServices.agentSession`. The default plugins are `sqlite-conversations`, `sqlite-approvals`, and `sqlite-agent-sessions`. A replacement provides a synchronous factory that receives the host’s opened SQLite connection after migrations. Reuse `sqliteStateFactories` to delegate to the standard implementation. Keep writes, receipts, and event cursors on the supplied connection so they commit with the host transaction.

## Semantic memory

Register `semanticMemoryPlugin(search)` from `@hyperbot/memory-semantic` in a profile extension. The search callback accepts `{ botId, visibility, query, signal }` and returns ranked `{ id, version }` references. Scope the index by Bot and honor `visibility: "shared"`. The runtime verifies each reference against current storage and ignores foreign, deleted and obsolete rows. A failed search or a 1.5-second deadline leaves lexical recall available.

```js
import { cosineSearch, semanticMemoryPlugin } from "@hyperbot/memory-semantic";

export function memoryPlugin(embed, visibleVectors) {
  return semanticMemoryPlugin(cosineSearch(embed, visibleVectors, 0.75));
}
```

Supply an async `embed(text, signal)` and a synchronous `visibleVectors(scope)` returning an iterable of `{ id, version, vector }`. Use the same embedding model for queries and indexed notes. The operator owns vector generation, refresh and deletion. The default profile starts without an embedding service.

## Native Agent Core Skills

Add `nativeSkillsPlugin` from `@hyperbot/skills` to a profile extension. Supply a local Markdown file with YAML `name` and `description`, plus explicit grants for each Bot and operator. Declare `@hyperbot/skills` as a dependency of your extension package.

```js
import { nativeSkillsPlugin } from "@hyperbot/skills";

export default {
  apiVersion: 1,
  id: "status-skill",
  version: "1",
  plugins: [
    nativeSkillsPlugin([{
      name: "status-report",
      file: new URL("./skills/status-report/SKILL.md", import.meta.url),
      grants: [{ botId: "REPLACE_WITH_BOT_ID", userId: "local-owner" }],
    }]),
  ],
};
```

```markdown
---
name: status-report
description: Organize a status report for the operator.
---
Start with the current status. Then list blockers and the next action.
```

The shared catalog reads authorized metadata first. A small catalog lists names and descriptions in `read_skill`. Above 2,048 characters the model gets `search_skills`. The host shortlists up to 1,024 summaries and Agent Core BM25 and Symphony select up to five. Only the selected document goes to `SkillUseRail` and `SkillTool`. The optional PPTX plugin contributes `make-presentation` to this catalog and keeps `generate_pptx` for file creation.

Use a UTF-8 `SKILL.md` of at most 7,168 bytes with single-line `name` and `description` in the first 2,048 bytes. To require an explicit user command, set `disable-model-invocation: true` in the header or `userOnly: true` on the entry. A message beginning with `/status-report` makes that Skill eligible for the turn. Grant checks still apply.

A Skill can declare up to 12 attached resources under `references/`, `assets/`, or `scripts/`. Each has a maximum of 4,096 bytes. The base `read_skill` response lists the paths, and `read_skill` with a `path` loads one resource at a time.

For a directory of bundles, register this plugin in the same extension. Each direct subdirectory must match its Skill name.

```js
import { filesystemSkillsPlugin } from "@hyperbot/skills-filesystem";

const localSkills = filesystemSkillsPlugin([{
  directory: "/srv/hyperbot/approved-skills",
  grants: [{ botId: "REPLACE_WITH_BOT_ID", userId: "local-owner" }],
}]);
```

The first authorized entry wins for duplicate names. A matching `denied` grant excludes the name. The catalog skips malformed headers and symbolic links. Keep roots under operator control. Metadata and resource revisions refresh when offers are rebuilt. A changed catalog invalidates an earlier read binding, so start a fresh task if the bundle changed during a pause.

Add optional `resources` to a Skill entry in the profile. Each entry maps a path inside the Skill to an explicit local file.

```js
resources: [{ path: "references/template.md", file: new URL("./template.md", import.meta.url) }],
```

The main Skill response lists its attached paths. The Bot can call `read_skill` again with the same `name` and one of those `path` values to retrieve the selected text. Each Skill can have up to eight UTF-8 resources of 4,096 bytes each under `references/`, `assets/`, or `scripts/`. Resources have the same grants as their Skill. Changes to resource content update the tool's durable binding for new runs.

A grant matches its Bot and user exactly. Omitted `applicationId`, `groupId`, and `automationSource` restrict the grant to direct, operator-initiated runs. Supply those fields explicitly to grant access to a shared context. This provider exposes the staged Markdown and uses the existing run tool approval flow for any separate action.

## Restricted run hooks

Install `@hyperbot/hooks` in your extension package and add `nativeRunHooksPlugin` to the profile.

```js
import { nativeRunHooksPlugin } from "@hyperbot/hooks";

export default {
  apiVersion: 1,
  id: "review-hooks",
  version: "1",
  plugins: [nativeRunHooksPlugin([{
    botId: "REPLACE_WITH_BOT_ID",
    userId: "local-owner",
    guidance: ["For a review request, report findings and cite the file names."],
    deniedTools: ["save_text_artifact"],
  }])],
};
```

A rule matches the Bot, user, application, group, and automation source. Omitted `applicationId`, `groupId`, and `automationSource` match direct, operator-initiated runs. Matching rules can contribute up to eight guidance strings of 600 characters each and up to 32 denied tool names per run.

Agent Core applies guidance in `before_model_call` and rejects matching calls in `before_tool_call`. Hyperbot also checks the restrictions before host-side tool dispatch. Persistent runs bind the active hook revision to their checkpoint. Startup interrupts a paused run with `run_hooks_changed` if its selected policy has changed.

A downstream plugin can contribute a synchronous selector to `runHookServices.policies`. It receives only the run scope and should return the same declarative guidance or tool names for the same scope until the policy changes. The Worker receives data over its private protocol. Policy rules grant no tool access and approvals still follow the host flow.

## Model usage and caps

Agent Core records a receipt for each admitted model call and reports tokens when the provider supplies them. Receipts include Agent execution, native context compaction and Bot memory extraction. Receipts store model and call metadata along with token counts. Chat shows current-month usage. Apps use `usage({ from, to, botId, groupBy })` for the submitting user and application scope and `runUsage(runId, attempt)` for a task in that scope. Dates are inclusive UTC days based on model-call admission. Groups include `bot`, `model`, `purpose` and `day`. Older runs retain existing token data in their run reports. Date-range totals use calls with a timestamp, which are recorded after the migration.

Add `modelCapsPlugin` in a profile extension to set server and Bot limits. Custom plugins provide `usageServices.policy` and select limits from the authorized model call scope.

```ts
import { modelCapsPlugin } from "@hyperbot/usage";

export default {
  apiVersion: 1, id: "my-caps", version: "1",
  plugins: [modelCapsPlugin({
    server: [{ period: "month", tokens: 1_000_000 }],
    bots: { "your-bot-id": [{ period: "attempt", calls: 8 }, { period: "day", calls: 100, automatedOnly: true }] },
  })],
};
```

Call caps reserve a slot before dispatch, including parallel requests and calls whose usage is unknown. Token caps stop subsequent admissions once reported totals reach the cap. Requests already admitted may finish and report more tokens. The policy can target automation and background memory extraction with `automatedOnly`. The built-in safety cap still applies to each native execution. Profiles can apply different caps to server and Bot scopes, inspired by OpenMausBot's usage controls. [OpenMausBot usage documentation](https://github.com/milind-soni/OpenMausBot/blob/main/docs/self-hosting.md#usage-and-costs)

An extension wrapping the default context compressor or memory extractor should forward the optional model budget grant to the installed Agent Core provider. This keeps helper calls inside the same admission and reporting boundary.

## In-flight instructions

Standard profiles enable Agent Core steering for human-owned conversations and direct tasks. Disable `run-steering` in a profile or replace its policy with `nativeSteeringPlugin` from `@hyperbot/steering`. Each explicit grant identifies a Bot and human task owner. Set `applicationId`, `groupId` or `automationSource` to grant the corresponding scope. Omitted values select the local application, a private run and a chat or direct task. A custom plugin can provide `steeringServices.policy` with an ID, version and a `permits(scope)` function. Use a new version when changing a policy's behavior.

```ts
import { nativeSteeringPlugin } from "@hyperbot/steering";

export default {
  apiVersion: 1, id: "my-steering", version: "1",
  plugins: [nativeSteeringPlugin([{ botId: "your-bot-id", userId: "local-owner" }])],
};
```

Chat sends plain follow-ups to the current eligible run by default and keeps the message in the conversation. Applications can set `steerIfActive: true` on a message dispatch to use this behavior. The dispatch returns a `steering` receipt and no new run when it attaches to an existing run. Explicit handoffs, multi-Bot mentions, attachments and quoted messages start their own turns. Applications can also check `runSummary(id).canSteer`, submit via `steerRun(runId, text, idempotencyKey, expectedAttempt)`, and read `runSteering(runId, attempt)`. Each attempt accepts up to eight text instructions of 2,000 characters each.

The host stores accepted instructions in order and Agent Core reads them at model boundaries. An instruction queued while a task waits for an answer or approval is delivered when that task resumes. The existing question or approval keeps its own answer and permission controls. An update can supersede a newly proposed tool call before dispatch. Instructions apply to their original attempt through restarts and are visible through receipts to the submitting scope. Receipts distinguish queued, confirmed, undelivered and unconfirmed delivery. An unconfirmed receipt means the instruction reached model-call preparation and the host has no confirmation. Retry the original submission with its original key to check its status. The capability and delivery outcomes follow the pattern described by OpenMausBot. [OpenMausBot steering contract](https://github.com/milind-soni/OpenMausBot/blob/main/server/contracts.ts)

## Web search

For a source checkout, `pnpm full` loads [`examples/full-local.profile.json`](../examples/full-local.profile.json) and enables web research tools on the launcher Bot. To load search alone, use the profile below.

Load both plugins to offer `web_search` in a profile. From a source checkout, start the API with `HYPERBOT_PROFILE=examples/web-search.profile.json` after building the workspace. In an installed application, add the plugins to your own extension module.

```ts
import { dshDeepSeekSearchPlugin, webSearchToolPlugin } from "@hyperbot/web-search";

export default {
  apiVersion: 1, id: "web-search", version: "1",
  plugins: [
    dshDeepSeekSearchPlugin({ apiKey: () => process.env.DEEPSEEK_API_KEY }),
    webSearchToolPlugin({ dshOutput: true }),
  ],
};
```

Grant each Bot access with `client.setBotTool(botId, "web_search", true)`. Jiuwen Agent Core executes the published DSH tool from `@deepseek-ai/dsh-tool-web`. DSH validates and merges up to ten queries, returns up to ten sources and renders the result for the model. The research profile uses DSH's official DeepSeek search provider, which makes an auxiliary Messages model request per distinct query. These requests incur additional model usage. A credential resolver supplies the current key. An optional `baseURL` can select a trusted compatible Messages gateway.

The existing `deepSeekSearchPlugin` selects the direct Search API backend. Both providers use the same DSH tool. Set `dshOutput: true` for the upstream text presentation. Integrations consuming Hyperbot's structured result can keep the default JSON presentation.

With the Jiuwen Agent Core runtime and persistence plugin, the same Bot grant offers `download_public_file`. It saves a direct public HTTP(S) download of up to 32 MiB to the task. The worker validates redirects and resolved addresses. For public research and files, the Bot uses the web tools first. Use the Bot computer for tasks that need its browser session, browser interactions, or desktop apps.

To use a different backend, supply a plugin that provides `webSearchService`. Keep the same `webSearchToolPlugin()` and Bot grants. Provider IDs are stable identifiers of up to 53 characters. [DeepSeek Harness Web Access](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/web.md)

## Task sandbox

When the optional `@hyperbot/sandbox` package, Docker and the local `hyperbot-sandbox:python3.12` image are available, the default profile offers `sandbox_python` and `sandbox_bash` to each Bot. Tasks run in disposable containers with no network or access to the host filesystem. Explicit artifact IDs stage files granted to the current task. Applications can replace the sandbox runner with a plugin. To add the local image, run `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image`. Minimal deployments built with `--no-optional` can run Agent Core and built-in local tools without the sandbox package.

In private conversations, files delivered in the Bot's immediately preceding reply or quoted Bot reply are in scope for the follow-up. Jiuwen Agent Core reads PDFs up to 32 MiB in that path.

## MCP tools and resources

Add `mcpPlugin` from `@hyperbot/mcp` to the profile. Each entry describes an MCP server, its allowed tools and resources, and the Bot and operator grants for each capability.

```js
import { mcpPlugin } from "@hyperbot/mcp";

const grant = [{ botId: "REPLACE_WITH_BOT_ID", userId: "local-owner" }];

export default {
  apiVersion: 1,
  id: "bulletin-mcp",
  version: "1",
  plugins: [mcpPlugin([{
    name: "bulletin",
    url: "https://bulletin.example/mcp",
    tools: [
      { name: "read", effect: "read", grants: grant },
      { name: "append", grants: grant },
    ],
    resources: [{ name: "today", uri: "memo://bulletin/today", grants: grant }],
  }])],
};
```

Tools appear as `mcp_bulletin_read` and `mcp_bulletin_append`. Set an explicit `exposedName` beginning with `mcp_` if generated names collide. Omitted `applicationId`, `groupId`, and `automationSource` match direct, operator-initiated runs. Assign `effect: "read"` only for tools the operator has verified as read-only. Write approval is the default, independent of MCP server annotations. [MCP tool annotations](https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/)

Streamable HTTP is the default transport. For a legacy SSE server set `transport: "sse"` and supply its SSE URL. Use HTTPS or literal loopback HTTP. `authorization` supplies the fixed credential for the remote server. The Worker uses a direct connection and restricts SSE message delivery to the configured origin. [MCP transport reference](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

For a local process set `transport: "stdio"`, provide an absolute `command`, and optionally set `args`, an absolute `cwd`, and `env`. The executable runs on the Worker host with its process permissions. The transport passes the SDK's standard process environment and any variables named explicitly in the profile. Configure executables you trust.

The configured resource appears as `mcp_bulletin_resource_today`, a read-only tool bound to that exact catalog URI. A profile can grant just resources, just tools, or both. Hyperbot checks the resource descriptor on every read and delivers up to 4,096 characters of text. Resource identifiers travel in MCP messages to the configured server.

The catalog must be reachable when the profile activates. Hyperbot rechecks the selected schema or resource descriptor and scope before dispatch. Changing connection settings or a tool definition invalidates old approvals. A write with an unknown outcome is recorded for verification, with one outbound submission.

## Example tool

```js
import { toolServices } from "@hyperbot/core";

export default {
  apiVersion: 1,
  id: "release-tools",
  version: "1",
  plugins: [{
    id: "release-channel",
    version: "1",
    contributes: [toolServices.registered],
    activate(host) {
      host.contribute(toolServices.registered, {
        definitions: () => [{
          name: "release_channel",
          version: "1",
          description: "Return the configured release channel.",
          effect: "read",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        }],
        async execute(_name, _parameters, context) {
          context.signal.throwIfAborted();
          return { content: "internal" };
        },
      });
    },
  }],
};
```

Each additional provider declares a contribution to `toolServices.registered` or `toolServices.scoped`. The runtime collects providers with their plugin IDs and versions. Use `provides` and `host.provide` for single-owner services such as `toolServices.local`.

Provide `toolServices.local`, `toolServices.memory`, `toolServices.attachments`, `toolServices.handoff`, or `executionToolServices.desktop` in a profile to replace that bundled tool provider. These services can be supplied by separate plugins. The desktop service is a factory that receives the store, the selected Computer manager, and the artifact store and returns a tool provider with the desktop run lifecycle methods. Attachment and handoff providers use the scoped tool contract. The host records each replacement's identity and checks it along with the tool definition when resuming paused work. The bundled providers retain their existing durable bindings.

Enable the tool for a bot with `setBotTool(botId, "release_channel", true)`. Use `effect: "write"` for operations that require approval. Write tool implementations should report an unknown outcome when an external operation may have run without a receipt. The host records tool definitions and implementation versions when it asks for approval and rechecks them when continuing a run.

## Attachment reading

Profiles with local tools enabled load Agent Core's document reader by default. A profile extension can replace it by providing `toolServices.attachmentReader`. A custom host can register the bundled reader with `nativeAttachmentReaderPlugin()`.

For PNG, JPEG, and WebP attachments up to 8 MiB, `read_artifact` passes the original image to a model that supports images. The model provider may impose its own limits.

Attach a PDF, Word document (`.docx`), Excel workbook (`.xlsx`), or PowerPoint presentation (`.pptx`) and ask the Bot to read it. `read_artifact` returns pages of text from authorized attachments. Agent Core extracts PDF text, Word paragraphs and tables, workbook sheets and values, and slide text, tables, and speaker notes. It reads workbook formula results if the file has cached them. The parser runs locally with bounded input, runtime, and output. The Bot's normal model call receives the extracted text. [Agent Core parser reference](https://github.com/openJiuwen-ai/agent-core/blob/develop/docs/en/SUMMARY.md)

For ZIP, call `read_artifact` without `member` for the index, then pass the exact listed path to read one supported file. The reader opens that member in memory. It accepts supported document formats and common UTF-8 text files, with no recursive archive reading.

For MP3 and WAV, configure the Agent Core Worker with `AUDIO_API_KEY`, `AUDIO_TRANSCRIPTION_MODEL` (for example `whisper-1`), and optionally `AUDIO_BASE_URL`. Agent Core sends the bytes of an authorized audio attachment to that provider when the Bot calls the reader. Audio uses its own explicit credentials and model. Transcription pages use the same offsets as documents.

The reader handles files up to 8 MiB and exposes up to 100,000 Unicode characters per document. The PDF reader caps documents at 200 pages. On the first read, it also renders a preview when the first page contains images or drawings or has no extractable text. Vision-capable models receive the preview alongside the extracted text. Text-only models still receive the text. The workbook reader caps the parsed grid at 50,000 cells.

## Ports

An alternate `AgentRuntime` can import the recovery errors from `@hyperbot/core`. Throw `WorkerUnavailable` when execution was never accepted so the queue can retry dispatch. Use `WorkerInterrupted` when execution may have started and `ContinuationUnavailable` when the saved continuation cannot be reopened.

| Port | Contract and replacement behavior |
| --- | --- |
| `agentServices.context`, `agentServices.memoryRecall` | Select from authorized message or memory inputs. A context provider can specify `tokenBudget`, which also limits fallback history and is recorded in the run snapshot. A reusable compressor can receive the previous source-linked summary for an authorized private conversation. The built-in recall provider uses Agent Core's in-memory BM25 ranker with pinned notes first. Literal keyword matching covers queries outside the native tokenizer and provides a fallback when retrieval fails. |
| `agentServices.models` | Supply `list(signal)` and optionally depend on `agentServices.nativeModels`. Curate provider models or declare their image support. Return `{ defaultModelId, models: [{ id, acceptsImages }] }` with unique IDs and an entry for the Worker default. This lists choices for new profile edits. Model inference still uses the Worker provider endpoint and Agent Core. |
| `agentServices.memoryCapture` | Classify durable preferences in completed private owner messages. Return exact statements from the supplied candidates. The host verifies the evidence and writes through an idempotent memory adapter. |
| `executionServices.memoryCaptureRunner` | Build the background capture runner with reporting and an optional model budget grant. The bundled runner listens for committed capture jobs, resumes due work, and relinquishes an interrupted job on shutdown. |
| `executionServices.queue` | Create the execution queue for the profile's run store. Its start operation checks stored continuations and reclaims eligible queued work. The profile drains the queue before disposing of storage. |
| `executionServices.agentStateChannel` | Select the private transport for Worker checkpoints, approvals, and model accounting. An embedding activates `agentStateChannelPlugin`, creates a channel, supplies its bridge to the execution queue, and starts the channel before the queue. The bundled listener binds an ephemeral loopback port. |
| `eventServices.transport` | Replace the in-process notifications from `@hyperbot/events`. Implement `subscribe(topic, wake)` and return a function that removes the subscription. `notify(topic)` publishes a topic after a commit. Readers poll the durable log when a notification is lost or a transport is unavailable. |
| `persistenceServices.storeFactory` | Open the profile's `RuntimeStore` and its durable state. Implement the public operations, including idempotent admission, checkpoint recovery, owner and application scopes, and settled-run events. The factory receives the selected policies and storage adapters and supplies shutdown cleanup. The default opens SQLite and applies its existing migrations and adapter binding checks. |
| `automationServices.scheduleRunner`, `scheduleDispatch` | Build the schedule runner separately from its candidate source and transactional dispatcher. The bundled runner wakes the execution queue after a successful dispatch. A replacement calls the dispatcher to enforce authorization and occurrence deduplication. |
| `storageServices.memoryAdapter`, `storageServices.artifactAdapter` | Provide versioned adapters using the assigned data directory. The backup interface exports original records or bytes and supports safe, repeatable import. |
| `toolServices.attachmentReader` | Add text extraction for authorized task attachments. `supports` receives file metadata. `read` receives verified bytes, a character offset, and an abort signal. Return `{ text, nextOffset }` with up to 1,000 Unicode characters and a forward offset up to 100,000, or `null` at the end. The server keeps built-in image handling and falls back to its text or desktop-staging behavior for unclaimed formats. Increment the reader's version when extraction changes. Pending tool calls retain the original binding. |
| `toolServices.local`, `toolServices.registered` | Replace built-in local tools or add names. An independent provider version lets unchanged tools retain compatible approvals across extension updates. |
| `agentServices.memoryCapture` | Extract grounded private preferences. The built-in provider also offers the optional `review` method backed by Agent Core’s semantic conflict checker. The SQLite adapter applies a version-checked batch via `reconcileCapturedMemories`. A custom provider or store can omit review support and use exact deduplication. |
| `toolServices.memory`, `toolServices.attachments`, `toolServices.handoff` | Select the Bot memory proposal, task attachment reading, and group handoff tools independently. The host authorizes scoped operations and routes memory writes through the approval flow. |
| `executionToolServices.desktop` | Select the Agent's desktop tool provider while reusing the active Computer manager and its run lifecycle checks. |
| `computerServices.manager`, `connectorServices.gateway` | Select the Computer manager or connector gateway independently of its backend or transport. These ports are exported by `@hyperbot/execution/computers` and `@hyperbot/persistence`. Pending tool operations bind to the selected provider. |
| `toolServices.scoped` | Offer tools dynamically using the authorized run's `ToolScope`. Return only tools that run may use. The host validates their schemas and checks the module version and provider binding again before execution. The provider receives its original binding when the tool runs. |
| `platformServices.computerBackend`, `platformServices.desktopArchives` | Supply desktop lifecycle, view and input, optional browser and file operations, and offline profile export or restore. The standalone host expects 1024 × 768 frames and file transfer. Record a checkpoint revision when backend compatibility depends on the implementation. |
| `platformServices.connectorTransport` | Replace provider account linking, schema loading, execution, and triggers. Keep the configured toolkit allowlist and account boundaries. Return the verified event creation time in `occurredAt` as Unix milliseconds for new deliveries after a provider trigger has been rebound. A changed transport version invalidates continuations tied to the previous implementation. |

A Computer manager plugin initializes its backend and registers its shutdown with the profile before publishing `computerServices.manager`. A replacement built with `ComputerManager` calls `start()` during activation and registers `close()` with `host.onDispose`. The execution queue drains before the manager closes. The bundled manager retries an unavailable backend and preserves running desktops across profile restarts.

An application can call `openHyperbot` from `@hyperbot/platform` with a profile name or JSON path and the Worker address and token. It can supply trusted in-process plugins using the `plugins` option. The profile activates the same providers as the API launcher and starts the enabled execution services directly.

A runtime store replacement supplies `persistenceServices.storeFactory`. It can use the bundled adapter through `openSqliteRuntimeStorage` or own its storage and migration format. A provider using an independent format handles migration, backup, and restore for that format. The packaged backup CLI handles the bundled SQLite layout.

See [the extension contract](../packages/core/src/server-extension.ts), [tool interfaces](../packages/core/src/index.ts), and [context policy types](../packages/core/src/context.ts). Run the [headless release test](../tests/release/headless.test.mjs) for an example of a downstream TypeScript project that compiles and loads a separate tool and memory retriever.

The bundled worker uses Agent Core's `ContextEngine` and `FullCompactProcessor` when history needs compaction. It uses the configured model and requires no separate feature setting. The host keeps exact recent turns and can reuse a summary from the same private conversation, Bot, operator and application on the same strategy version. Reused summaries have up to 256 source IDs. Group runs compact the authorized history before the triggering message.

Replace the `agent-context` plugin to supply a `ContextCompressor`. Declare `agentServices.nativeContext` as a dependency to reuse the default policy or use `agentServices.runtime` to call Agent Core's native compaction with your own authorized sources and budget. Set `tokenBudget` on the policy to change the default of 12,000. Pass through the model and usage grant selected for the run. See the [context and memory architecture](architecture.md#context-and-memory). Give the policy a new version when changing its meaning. The host validates source references and falls back to recent turns if the compressor fails.

Enable automatic capture for a Bot in its settings or through `client.setMemoryCapture(botId, true)`. Capture is off by default. The bundled worker uses Agent Core’s `LongTermMemoryExtractor` for qualifying owner messages after their runs succeed. The host screens the message for likely credentials before sending candidates, uses validated evidence indices to retain the owner’s original text and checks authorization again before writing, and records the source run. Group messages, automations, attachment and quote messages, and existing history stay outside capture. The SQLite adapter deduplicates captured preferences and keeps a fingerprint when one is deleted. A custom memory store must implement `captureMemories` with its own idempotency receipt to run capture.

## PowerPoint file generation

Load [the example PPTX extension](../examples/pptx-plugin.mjs) in your profile, or run the API with `HYPERBOT_PROFILE=examples/pptx.profile.json` after building the workspace. Enable `generate_pptx` under the Bot's tools. The `@hyperbot/pptx` plugin contributes a structured write tool to Jiuwen Agent Core. It takes a cover title, a filename, and content slides with optional speaker notes.

When the generator is available to a Bot, its run hook directs presentation requests to the bundled Agent Core Skill. The Skill covers narrative, layouts, source notes, and file delivery. Chat asks the user to approve generation. The tool checks slide bounds and estimated text fit, then returns editable slides to the standard artifact store. A private conversation shows the download under the originating reply. Group artifacts follow the existing group publishing permissions. The default profiles omit the plugin. Base generation requires no desktop or office application.

For an additional render check, call `pptxPlugin({ renderer: libreOfficePptxRenderer({ soffice: "/path/to/soffice", pdfinfo: "/path/to/pdfinfo" }) })` in your extension. The optional adapter renders the generated deck to a temporary PDF and verifies every slide produced a page before attaching the PPTX. You can also supply a different renderer implementing `PptxRenderer`.

## Tool discovery and large results

When more than eight granted app tools use names such as `GITHUB_LIST_ISSUES`, the Agent Core Worker initially shows `tool_search` in place of those schemas. The model also sees a bounded catalog of granted deferred tool names. Groups that exceed its space budget show a count and a browse command. Use `list:all` or `list:<group>` to browse names without loading schemas, and follow the returned query to read the next page. Use a full name, `select:name_a,name_b`, or BM25 keyword search to load the matching schemas and call the tools by their original names. Existing permissions and approvals still apply. An explicit discovery mode on a regular tool overrides the automatic naming rule. See [tool discovery and memory references](#tool-discovery-and-memory-references).

For read-only host tools, the Worker distinguishes returned content, explicitly empty results, and read failures. It prompts the model to change sources or finish when successive reads supply no new evidence. Before answering with deferred tools enabled, the model checks each requested item and names any unresolved items.

Plugins that contribute run hooks receive the frozen offered tool names alongside the run scope. Use them to add task guidance only when its required tools are offered. Tool results exceeding the inline limit can be read in pages within the same run and attempt where the result paging plugin is enabled. The host retains up to 128,000 characters per result.

## Feature switches

Set the profile’s `disableFeatures` array. Supported values are `subagents`, `session-search`, `group-chat`, `bot-handoff`, `bot-memory`, `context-history`, `local-tools`, `schedules`, `webhooks`, `desktop-cua`, `app-connections`, and `connector-triggers`. Disabling groups also disables handoffs. Disabling app connections also disables connector triggers. Stored history stays available under its existing permissions. A run that depends on a now-disabled capability can be interrupted with an explicit code. Clients should inspect `GET /v1/capabilities` before displaying controls.
## Native web research

The [web research extension](../examples/web-research-plugin.mjs) combines a replaceable search provider with Agent Core's webpage text extraction. Enable `web_search` and `fetch_webpage` for the Bot. The worker accepts public HTTP or HTTPS pages and verifies each redirect and DNS connection before reading text. The tool supplies the final source URL and marks the extracted content as untrusted evidence.

Enable the variant with `webSearchToolPlugin({ nativeReader: true })`. Set `searchQueries` and `fetchedPages` in the profile to adjust the independent research budgets. The plugin deduplicates results within an active run and reports new sources and remaining retrieval opportunities. Pass one URL for inline text or up to sixteen URLs to save a JSON attachment with per-source text, availability and truncation flags. The example research profile allows 96 distinct pages per run. A sandbox can process up to eight authorized inputs totaling 16 MiB offline, including files produced in the same run. Inline reads return up to 12,000 characters, and batch reads retain up to 131,072 per page.

### Group routing

Add `examples/group-routing-plugin.mjs` to an application profile to route unmentioned human group messages. It replies through the quoted Bot when it is still a member, or picks the first Bot in group order. Pass `fallback: "quiet"` to require a quote or a match in your policy.

`groupRoutingPlugin({ select })` lets an extension choose silence, one Bot, several Bots, or one coordinator. Its callback is synchronous and receives the message and current Bot names and IDs. Each selected Bot runs through the normal Agent Core execution path. A coordinator selection designates one initial recipient. The decision is stored with the message and survives retries and restarts. Explicit mentions take precedence and go directly to the named group members.

### Private team drafts

`@hyperbot/group-team` can plan up to four private draft tasks for a coordinator route. The planner selects existing group Bots with a valid Bot grant and can grant a bounded set of read-only tools. Each draft runs in its own Agent Core execution. The planner can accept a draft, reject it, or request one revision. Group members see progress counts and the coordinator's consolidated reply. Draft text enters the coordinator's model context as untrusted evidence. Cancellation stops the outstanding draft work and membership changes revoke access.

`examples/group-team-plugin.mjs` shows how a profile can route a `team:` group request. Plans and draft outcomes are stored with the original coordinator task and recovered after a restart.
