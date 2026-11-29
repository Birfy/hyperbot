# Server extensions

Build against `@hyperbot/core`. A default export implements `ServerExtensionV1` with `apiVersion: 1`, a stable `id`, and a `version`. Set `HYPERBOT_SERVER_EXTENSION` to a local module path or `HYPERBOT_SERVER_EXTENSIONS` to a JSON array of paths.

```sh
export HYPERBOT_SERVER_EXTENSIONS='["/srv/hyperbot/tools.mjs","/srv/hyperbot/storage.mjs"]'
pnpm start
```

Load only modules supplied by the deployment operator. They execute inside the server process. Each singleton port has one owner. Multiple custom tool providers can coexist when their tool names are distinct.

## Replace a plugin

The current agent profile loads `agent-core`, `agent-context`, `agent-models`, `bot-memory-recall`, and `bot-memory-capture`. Include a `plugins` array in a `ServerExtensionV1` module to replace one by ID or add a plugin. Declared service dependencies determine startup order. `onDispose` registers cleanup for shutdown and failed startup. A replacement supplies the same services to existing consumers.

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

The existing port configuration below remains available. New services can be declared with `pluginService<T>(id)`. See [the development goal](development-goal.md) for the profile migration and verification requirements.

## Example tool

```js
export default {
  apiVersion: 1,
  id: "release-tools",
  version: "1",
  toolProviders: [{
    implementation: { id: "release-metadata", version: "1" },
    definitions() {
      return [{
        name: "release_channel",
        version: "1",
        description: "Return the configured release channel.",
        effect: "read",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      }];
    },
    async execute(name, parameters, context) {
      context.signal.throwIfAborted();
      return { content: "internal" };
    },
  }],
};
```

Enable the tool for a bot with `setBotTool(botId, "release_channel", true)`. Use `effect: "write"` for operations that require approval. Write tool implementations should report an unknown outcome when an external operation may have run without a receipt. The host records tool definitions and implementation versions when it asks for approval and rechecks them when continuing a run.

## Ports

| Port | Contract and replacement behavior |
| --- | --- |
| `identity`, `authorization` | Map presented identity to a registered credential and constrain effective scopes. The host still checks revocation, origins, resources, and membership. |
| `messageRouter`, `handoffPolicy` | Select eligible bots in a group and restrict handoffs. Persisted dispatch decisions are reused on idempotent callbacks. |
| `contextCompressor`, `memoryRetriever` | Select from authorized message or memory inputs. Context snapshots retain provenance and policy version. A reusable compressor can receive the previous source-linked summary for an authorized private conversation. New memory retrieval can fall back to the built-in keyword policy. |
| `modelCatalog` | A factory receives the built-in catalog and returns `list(signal)`. Curate provider models or declare their image support. Return `{ defaultModelId, models: [{ id, acceptsImages }] }` with unique IDs and an entry for the Worker default. This lists choices for new profile edits. Model inference still uses the Worker provider endpoint and Agent Core. |
| `memoryCapture` | Classify durable preferences in completed private owner messages. Return exact statements from the supplied candidates. The host verifies the evidence and writes through an idempotent memory adapter. |
| `memoryStore`, `artifactStore` | Provide versioned adapters using the assigned data directory. The backup interface exports original records or bytes and supports safe, repeatable import. |
| `attachmentTextReader` | Add text extraction for authorized task attachments. `supports` receives file metadata. `read` receives verified bytes, a character offset, and an abort signal. Return `{ text, nextOffset }` with up to 1,000 Unicode characters and a forward offset up to 100,000, or `null` at the end. The server keeps built-in image handling and falls back to its text or desktop-staging behavior for unclaimed formats. Increment the reader's version when extraction changes. Pending tool calls retain the original binding. |
| `localTools`, `toolProviders` | Replace built-in local tools or add names. An independent provider version lets unchanged tools retain compatible approvals across extension updates. |
| `scopedToolProviders` | Offer tools dynamically using the authorized run's `ToolScope`. Return only tools that run may use. The host validates their schemas and checks the module version and provider binding again before execution. The provider receives its original binding when the tool runs. |
| `computerBackend`, `desktopArchives` | Supply desktop lifecycle, view and input, optional browser and file operations, and offline profile export or restore. The standalone host expects 1024 × 768 frames and file transfer. Record a checkpoint revision when backend compatibility depends on the implementation. |
| `connectorTransport` | Replace provider account linking, schema loading, execution, and triggers. Keep the configured toolkit allowlist and account boundaries. Return the verified event creation time in `occurredAt` as Unix milliseconds for new deliveries after a provider trigger has been rebound. A changed transport version invalidates continuations tied to the previous implementation. |
| `scheduleSource`, `webhookIngress` | Select candidate schedule IDs or authenticate raw webhook requests. The host retains final due-time, permission, deduplication, and destination checks. `verifyBearer` is optional for custom webhook ingress. |
| `resultPublisher` | Publish via the transaction's group-write callback. Delivery receipts preserve the publisher version and support retry from saved output. |

See [the extension contract](../packages/core/src/server-extension.ts), [tool interfaces](../packages/core/src/index.ts), and [context policy types](../packages/core/src/context.ts). Run the [headless release test](../tests/release/headless.test.mjs) for an example of a downstream TypeScript project that compiles and loads a separate tool and memory retriever.

The bundled worker uses Agent Core's `ContextEngine` and `FullCompactProcessor` when history needs compaction. It uses the configured model and requires no separate feature setting. The host keeps exact recent turns and can reuse a summary from the same private conversation, Bot, operator and application on the same strategy version. Reused summaries have up to 256 source IDs. Group runs compact the authorized history before the triggering message.

Supply a `ContextCompressor` object or a `contextCompressor({ defaultCompressor, summarize })` factory. The default policy preserves exact recent turns and handles summary carry-forward. The `summarize` callback invokes Agent Core's native compaction using the installed worker. A custom policy can pass it to `RollingSummary` or choose its own authorized sources and budget. Pass through the model selection supplied to `compact` to keep semantic compaction on the run's model. See the [README example](../README.md#customize-context-with-agent-core). Give the policy a new version when changing its meaning. The host validates source references and falls back to recent turns if the compressor fails.

Enable automatic capture for a Bot in its settings or through `client.setMemoryCapture(botId, true)`. Capture is off by default. The bundled worker uses Agent Core’s `LongTermMemoryExtractor` for qualifying owner messages after their runs succeed. The host screens the message for likely credentials before sending candidates, uses validated evidence indices to retain the owner’s original text and checks authorization again before writing, and records the source run. Group messages, automations, attachment and quote messages, and existing history stay outside capture. The SQLite adapter deduplicates captured preferences and keeps a fingerprint when one is deleted. A custom memory store must implement `captureMemories` with its own idempotency receipt to run capture.

## Feature switches

Set `HYPERBOT_DISABLED_FEATURES` to a comma-separated list. Supported values are `group-chat`, `bot-handoff`, `bot-memory`, `context-history`, `local-tools`, `schedules`, `webhooks`, `desktop-cua`, `app-connections`, and `connector-triggers`. Disabling groups also disables handoffs. Disabling app connections also disables connector triggers. Stored history stays available under its existing permissions. A run that depends on a now-disabled capability can be interrupted with an explicit code. Clients should inspect `GET /v1/capabilities` before displaying controls.
