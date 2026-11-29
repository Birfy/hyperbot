<div align="center">
  <img src="docs/assets/hyperbot.png" width="112" height="112" alt="Hyperbot logo">
  <h1>Hyperbot</h1>
  <p><strong>A headless runtime for bots that remember, collaborate, and use computers.</strong></p>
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
  Clients["CLI · Chat · Workbench · your app"] <-->|"HTTP + SSE"| API["Hyperbot API · TypeScript"]
  Triggers["Schedules · Webhooks · Composio events"] --> API
  API <--> State[("SQLite · runs, messages, memory")]
  API <-->|"Execution + tool protocol"| Worker["openJiuwen Agent Core · Python"]
  API --> Tools["Tools · Composio · bot desktops"]
```

The TypeScript server owns the public API, Bot and group membership, conversations, run state, permissions, approvals, recovery, and delivery receipts. It stores that state in SQLite. The Python worker delegates Agent execution, interruption and continuation to openJiuwen Agent Core. It also uses Agent Core's `ContextEngine` and `FullCompactProcessor` for older conversation history and `LongTermMemoryExtractor` for optional Bot preference capture. The personal launcher is single-user by default. Applications that need shared groups and separate credentials can use the full server setup.

## Plugins

Hyperbot's architecture goal is **everything is a plugin**. `@hyperbot/runtime` starts declared dependencies, makes services available to their consumers, and unwinds registrations on shutdown or failed activation. Capability implementations belong in separately buildable `@hyperbot/*` packages. Choose `personal`, `minimal`, `application`, or a local JSON profile with `HYPERBOT_PROFILE`. The [development goal](docs/development-goal.md) tracks the remaining migrations and acceptance checks.

| Capability | Built-in behavior and extension points |
| --- | --- |
| Application UI and flows | Build an independent client with versioned HTTP, resumable SSE, or `@hyperbot/sdk`. The server starts without either reference UI. |
| Context | `agentServices.context` selects and compacts authorized history. A policy factory can reuse the default policy or call the installed Agent Core summarizer. |
| Models | `agentServices.models` supplies the choices available to Bot owners. The built-in catalog reads the configured provider's model list. Select a model in Bot settings or through the SDK. |
| Bot memory | `storageServices.memoryAdapter`, `agentServices.memoryRecall`, and `agentServices.memoryCapture` replace storage, recall, and preference extraction independently. Defaults are SQLite, keyword recall, and per-Bot opt-in extraction through Agent Core. |
| Tools | `toolServices.local` replaces the bundled set. Contribute to `toolServices.registered` for per-Bot tools or `toolServices.scoped` for eligible runs. Agent Core requests tools and the server validates and dispatches them. |
| Files and images | `storageServices.artifactAdapter` replaces byte storage. `toolServices.attachmentReader` supports additional file formats through `read_artifact`. The server owns attachment access and image validation. |
| Bot computers | `platformServices.computerBackend` supplies desktop lifecycle, screen, and input for each Bot. `platformServices.desktopArchives` handles offline profiles. The bundled backend uses Docker. |
| Connected apps | `platformServices.connectorTransport` replaces account linking, tool execution, and provider events. The bundled transport uses Composio. |
| Groups and handoff | `groupServices.router` selects eligible Bot members. `groupServices.handoff` constrains who can receive delegated work. The host checks membership and records the handoff. |
| Schedules, webhooks, and delivery | `automationServices.schedulePoller` selects due candidates, `automationServices.webhookIngress` verifies signed input, and `groupServices.publisher` implements group delivery through a transactional sink. The host owns rules and deduplication. |
| Identity and authorization | `accessServices.identity` resolves application credentials. `accessServices.authorization` constrains scopes. The host checks resource grants and revocation. |

Deployment operators install trusted modules through the [server extension contract](packages/core/src/server-extension.ts). Bots inherit the Worker model unless an owner selects a model. The provider endpoint and credentials are configured on the Worker.

### Add a tool

Save this example as `release-tools.mjs` in a package that depends on `@hyperbot/core`.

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

Load the module when starting the base:

Create a `profile.json` next to the module and launch it with `HYPERBOT_PROFILE=./profile.json pnpm bot:serve`.

```json
{
  "base": "personal",
  "extensions": ["./release-tools.mjs"]
}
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
        compact(history, budget, signal, previous, model) {
          return native.compact(history, Math.min(3_000, budget), signal, previous, model);
        },
      });
    },
  }],
};
```

Save it as `short-history.mjs` and list it alongside the tool plugin in the profile’s `extensions` array. New runs use the policy automatically. The deployment's existing model credentials are shared by the Worker and its Agent Core capabilities.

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

Run `pnpm test` after building to run the core suite. The [verification guide](docs/operations.md#verification-and-ci) lists browser, desktop, and provider tests.
