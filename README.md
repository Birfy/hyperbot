<div align="center">
  <img src="docs/assets/hyperbot.png" width="112" height="112" alt="Hyperbot logo">
  <h1>Hyperbot</h1>
  <p><strong>A plugin-based application platform for bots that remember, collaborate, and use computers.</strong></p>
  <p>
    <a href="#quickstart">Quickstart</a> ·
    <a href="#demo">Demo</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#plugins">Plugins</a> ·
    <a href="docs/README.md">Documentation</a>
  </p>
</div>

Hyperbot is a headless application base for building bot products. Each bot has its own instructions, memory, tools, and computer identity. A desktop backend supplies its Linux desktop when configured. Bots can respond in a private chat, hand work off in a group, or run unattended from a schedule or webhook. Build your application on the HTTP API, resumable SSE, or TypeScript SDK. The chat and task workbench are optional reference clients that use the same public interfaces.

## Quickstart

You'll need Node.js 24, pnpm 11.25.0, Python 3.12, and an OpenAI-compatible model endpoint with tool calling.

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

Set `HYPERBOT_MODEL`, `HYPERBOT_MODEL_URL` (the provider's API base URL), and `HYPERBOT_MODEL_KEY` in `.env`. Start the single-user launcher.

```sh
pnpm bot:serve
```

In a second terminal, from the same checkout:

```sh
pnpm bot "Help me prioritize today's tasks."
```

The launcher starts the API and Agent Core worker and stores the bot, conversation, and memory in `data/personal/`. Try `pnpm bot "Remember: lead with the recommendation."` followed by another question.

[Run the browser apps or deploy the API and worker separately →](docs/getting-started.md)

## Demo

[![Animated preview of Hyperbot Chat asking for input and delivering a file](docs/assets/demo.gif)](docs/assets/demo.mp4?raw=true)

[Watch the full MP4 demo](docs/assets/demo.mp4?raw=true) · Recorded in Hyperbot Chat with a deterministic test model.

## Architecture

```mermaid
flowchart LR
  Clients["CLI · Chat · Workbench · your app"] <-->|"HTTP and SSE"| HTTP["@hyperbot/http"]
  Profile["Deployment profile"] --> Runtime["@hyperbot/runtime"]
  Runtime --> HTTP
  Runtime --> Providers["Capability plugins"]
  HTTP --> Providers
  Providers --> Worker["openJiuwen Agent Core · Python"]
  Providers --> DB[("SQLite · durable state")]
  Providers --> Integrations["Per-Bot Linux desktops · Composio"]
```

`apps/server` loads a profile and starts the API, a separate desktop host, or an offline maintenance command. `@hyperbot/runtime` resolves service dependencies, activates providers, and cleans them up on shutdown or failed startup. The same lifecycle applies to built-in and third-party plugins.

| Package | Responsibility |
| --- | --- |
| `@hyperbot/agent-core` | Python Agent Core worker and its TypeScript bridge. Jiuwen PersistentAgent executes text, file and desktop tasks with durable tool continuations. Agent Core also provides history compaction and Bot preference extraction. |
| `@hyperbot/execution` | Run queue and recovery, context assembly, tool dispatch, and coordination with the Bot's computer. |
| `@hyperbot/persistence` | SQLite state and migrations, with separately replaceable conversation, approval, session, memory, and artifact providers. |
| `@hyperbot/events` | Typed event notifications and bounded subscription waits for application streams and background runners. |
| `@hyperbot/platform` | Standard profile assembly and a TypeScript entry point for hosting Hyperbot inside an application. |
| `@hyperbot/http` | HTTP and resumable SSE for applications and incoming triggers. |
| `@hyperbot/mcp` | Optional Agent Core MCP tools with explicit grants and write approvals. |
| `@hyperbot/usage` | Optional caps on model calls and reported tokens across Bots and execution attempts. |
| `@hyperbot/steering` | Optional instruction delivery into an active run through the native Agent Core queue. |
| `@hyperbot/hooks` | Optional, declarative Agent Core runtime hooks scoped to a Bot and operator. |
| `@hyperbot/skills` | Optional, grant-scoped Skills loaded by the Agent Core worker. |
| `@hyperbot/automation` | Schedule polling, webhook verification, and opt-in approvals for follow-ups proposed during a conversation. |
| `@hyperbot/computer`, `@hyperbot/composio` | Per-Bot persistent desktop and CUA, plus account-bound connectors and app triggers. |
| `@hyperbot/computer-protocol` | Shared validation and wire types for desktop input, frames, and backups. |
| `@hyperbot/core`, `@hyperbot/contracts`, `@hyperbot/sdk` | Plugin contracts, public data and protocol types, and the client SDK. |

Chat and Workbench consume the public API as separate applications. An embedding can also start the execution queue with the private Agent Core state channel and omit the public API. The headless build, runtime, and plugin packages can be installed without either UI.

### Embed the standard runtime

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

Deploy `@hyperbot/platform` with `pnpm --filter @hyperbot/platform --prod --no-optional deploy --legacy DESTINATION` and select the `minimal` profile to omit the desktop host, Composio SDK, public HTTP API, and reference applications from an embedded installation. The Python Agent Core Worker remains required. A deployment using the built-in desktop or Composio backend includes the corresponding optional package.

## Plugins

**Everything is a plugin.** Use `HYPERBOT_PROFILE` as the entry point for provider selection. A JSON profile chooses a base, lists trusted extension modules, and can disable optional capabilities.

- `personal` is the default for `pnpm bot:serve` and gives one operator private Bot conversations.
- `minimal` starts private chat and direct runs with Agent Core, Bot memory, and file support.
- `application` enables multi-Bot groups, schedules, webhooks, and configured Computer and Composio integrations.

Each Bot retains its own memory and Computer identity across sessions. Computer availability depends on the selected backend and its configuration.

| Capability | Built-in behavior and extension points |
| --- | --- |
| Application UI and flows | Build an independent client with versioned HTTP, resumable SSE, or `@hyperbot/sdk`. The server starts without either reference UI. The profile selects the API adapter through `httpServices.api`. |
| Execution | `executionServices.queue` supplies dispatch, continuation recovery, and draining. `executionServices.agentStateChannel` connects the Worker to durable state over a dedicated loopback listener. |
| Context | `agentServices.context` selects and compacts authorized history. A policy factory can reuse the default policy or call the installed Agent Core summarizer. |
| Models | `agentServices.models` supplies the choices available to Bot owners. The built-in catalog reads the configured provider's model list. Select a model in Bot settings or through the SDK. |
| Bot memory | `storageServices.memoryAdapter`, `agentServices.memoryRecall`, and `agentServices.memoryCapture` replace storage, recall, and preference extraction independently. Defaults are SQLite, Agent Core BM25 recall, and per-Bot opt-in extraction through Agent Core. |
| Model usage and caps | Native Agent Core calls have scoped usage reports. Add `modelCapsPlugin` from `@hyperbot/usage` to enforce server or Bot limits through the profile. |
| In-flight instructions | Add `nativeSteeringPlugin` from `@hyperbot/steering` for selected Bot and operator scopes. Apps use `steerRun` and `runSteering` to send updates and check receipts. |
| Runtime hooks | Add `nativeRunHooksPlugin` to provide bounded model guidance and deny selected tools through native Agent Core rails. |
| Skills | Add `nativeSkillsPlugin` from `@hyperbot/skills` to a profile to grant operator-reviewed `SKILL.md` instructions and text resources to individual Bots. Agent Core loads the files and the Bot reads them on demand. |
| Tools | `toolServices.local` replaces the bundled set. Contribute to `toolServices.registered` for per-Bot tools or `toolServices.scoped` for eligible runs. Agent Core requests tools and the server validates and dispatches them. |
| Files and images | Attach text and images through the SDK or Chat. Add `nativeAttachmentReaderPlugin` from `@hyperbot/agent-core` for PDF, DOCX, and XLSX text extraction through `read_artifact`. The attachment tool, byte store, and reader each have a provider port. |
| Bot computers | `computerServices.manager` owns desktop initialization and idle maintenance. `platformServices.computerBackend` supplies desktop lifecycle, screen, and input for each Bot. `executionToolServices.desktop` supplies the Agent's desktop tools. `platformServices.desktopArchives` handles offline profiles. The bundled backend uses Docker. |
| MCP | Add `mcpPlugin` from `@hyperbot/mcp` to grant selected tools and text resources to Bots. It supports Streamable HTTP, SSE, and local stdio servers. |
| Connected apps | `connectorServices.gateway` selects the connected-app gateway. `platformServices.connectorTransport` selects the provider for account linking, tool execution, and events. The bundled transport uses Composio. |
| Groups and handoff | `groupServices.router` selects eligible Bot members. `groupServices.handoff` constrains who can receive delegated work. The host checks membership and records the handoff. |
| Schedules, webhooks, and delivery | `automationServices.scheduleRunner` manages polling, `schedulePoller` selects candidates, and `scheduleDispatch` admits due work transactionally. Webhook verification and group delivery have their own provider ports. |
| Runtime storage | `persistenceServices.storeFactory` opens the run store through the public `RuntimeStore` interface. The bundled SQLite provider composes its conversation, Agent session, and approval records through `stateServices`. |
| Event notifications | `eventServices.transport` supplies wakeups for committed topics. Event replay and access checks use the durable log. |
| Identity and authorization | `accessServices.identity` resolves application credentials. `accessServices.authorization` constrains scopes. The host checks resource grants and revocation. |

Deployment operators install trusted modules through the [server extension contract](packages/core/src/server-extension.ts). Bots inherit the Worker model unless an owner selects a model. The provider endpoint and credentials are configured on the Worker.

### Add a tool

In this checkout, save this example as `apps/server/release-tools.mjs`. For a standalone plugin package, declare `@hyperbot/core` as a dependency.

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

Create `apps/server/profile.json` next to the module. The profile resolves extension paths relative to its own location.

```json
{
  "base": "personal",
  "extensions": ["./release-tools.mjs"]
}
```

From the repository root, run the personal launcher with this profile.

```sh
HYPERBOT_PROFILE=./apps/server/profile.json pnpm bot:serve
```

Enable the tool in the Bot's settings or call `client.setBotTool(botId, "release_channel", true)` from an authorized SDK client. Ask the Bot which release channel it uses. Multiple tool providers can coexist with distinct names. Policies and storage adapters have one provider per port. Install only modules you trust to run in the server process. See [server extensions](docs/extensions.md) for versioning, access scopes, and storage migration.

### Customize context with Agent Core

An extension can set a smaller history budget and delegate compaction to the installed worker using the same model configuration as the Bot.

```js
import { agentServices } from "@hyperbot/core";

export default {
  apiVersion: 1,
  id: "short-history",
  version: "1",
  plugins: [{
    id: "agent-context",
    version: "1",
    requires: [agentServices.nativeContext],
    provides: [agentServices.context],
    activate(host) {
      const native = host.require(agentServices.nativeContext);
      host.provide(agentServices.context, {
        id: "short-agent-core-history",
        version: "1",
        reuseSummary: true,
        tokenBudget: 3_000,
        compact(history, budget, signal, previous, model, usageHost) {
          return native.compact(history, budget, signal, previous, model, usageHost);
        },
      });
    },
  }],
};
```

Save it as `apps/server/short-history.mjs` and list it alongside the tool plugin in the profile’s `extensions` array. New runs use the policy automatically. The deployment's existing model credentials are shared by the Worker and its Agent Core capabilities.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Getting started](docs/getting-started.md) | Local setup, browser clients, credentials, and provider configuration |
| [Architecture](docs/architecture.md) | Components, execution lifecycle, and recovery |
| [API and SDK](docs/api.md) | Auth, sessions, messages, memory, group handoffs, tool actions, and events |
| [Automation and integrations](docs/automation.md) | Schedules, webhooks, Composio, and delivery |
| [Bot computers](docs/computers.md) | Persistent desktops, browser tools, files, and human takeover |
| [Server extensions](docs/extensions.md) | Replaceable policies, stores, transports, and tools |
| [Operations](docs/operations.md) | Configuration, access, diagnostics, backups, and release checks |

Run `pnpm build` and `pnpm test` to check dependency resolution, provider replacement, and task recovery. GitHub CI also covers the reference apps, desktop isolation, and headless performance. The release workflow installs an independent plugin from package artifacts. The live suite exercises the real model and Composio. [Verification and CI](docs/operations.md#verification-and-ci) · [Development goal](docs/development-goal.md)
