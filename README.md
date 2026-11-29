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

Hyperbot gives each bot its own instructions, memory, tools, and optional Linux desktop. Bots can respond in a private chat, hand work off in a group, or run unattended from a schedule or webhook. Use the HTTP API, resumable SSE, or TypeScript SDK to build your own application. The chat and task workbench in this repository are optional reference clients.

## Quickstart

You'll need Node.js 24, pnpm 11.25.0, Python 3.12, and an OpenAI-compatible model endpoint with tool calling.

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r workers/agent/requirements.txt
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

The TypeScript API is the application base. It owns sessions, runs, durable state, authorization, approvals, and delivery. The Python worker runs agents through openJiuwen Agent Core. It also uses Agent Core's `ContextEngine` and `FullCompactProcessor` when older history needs compaction. The API retains the authorized source references and recent messages. Applications can host their own user interface or use the reference chat and workbench.

## Plugins

| Capability | How to extend it |
| --- | --- |
| Application UI and flows | Build an independent client with versioned HTTP, resumable SSE, or `@hyperbot/sdk`. |
| Context and Bot memory | Replace context selection policy, Bot preference extraction, memory retrieval, or versioned storage. The bundled worker uses Agent Core for semantic compaction and opt-in preference extraction. |
| Tools | Replace bundled local tools, add tools that can be enabled per Bot, or offer scoped tools for eligible runs. Agent Core requests tools and the host validates and dispatches them. |
| Computers, files, and connectors | Supply a computer backend, desktop archive adapter, artifact store, or connected-app transport. |
| Identity, routing, and delivery | Supply credential and authorization policies, group routing and handoff policies, a schedule source, webhook verification, or a result publisher. |

The base supplies run state, session history, permission checks, tool approvals, and delivery recovery for every application. Model selection currently comes from the worker configuration. The [server extension contract](packages/core/src/server-extension.ts) lists the available operator-installed ports.

### Add a tool

Save this example as `release-tools.mjs` in your checkout:

```js
export default {
  apiVersion: 1,
  id: "release-tools",
  version: "1",
  toolProviders: [{
    definitions() {
      return [{
        name: "release_channel",
        version: "1",
        description: "Read the release channel.",
        effect: "read",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      }];
    },
    async execute(_name, _input, { signal }) {
      signal.throwIfAborted();
      return { content: "internal" };
    },
  }],
};
```

Load the module when starting the base:

```sh
HYPERBOT_SERVER_EXTENSIONS='["./release-tools.mjs"]' pnpm bot:serve
```

Enable the tool in the Bot's settings or call `client.setBotTool(botId, "release_channel", true)` from an authorized SDK client. Ask the Bot which release channel it uses. Multiple tool providers can coexist with distinct names. Policies and storage adapters have one provider per port. Install only modules you trust to run in the server process. See [server extensions](docs/extensions.md) for versioning, access scopes, and storage migration.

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
