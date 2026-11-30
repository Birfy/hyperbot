# Hyperbot

Hyperbot is a headless, plugin-based application platform for building bot products. A TypeScript runtime composes `@hyperbot/*` plugins, and the Python worker runs openJiuwen Agent Core’s `PersistentAgent`. Each Bot has its own instructions, memory, tools, and Computer identity.

Build on the HTTP API, resumable SSE, or TypeScript SDK. Chat and Task Workbench are optional reference apps that use the same public interfaces.

## Quickstart

Requires Node.js 24, pnpm 11.25.0, Python 3.12, and an OpenAI-compatible model endpoint with tool calling.

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

Set `HYPERBOT_MODEL`, `HYPERBOT_MODEL_URL`, and `HYPERBOT_MODEL_KEY` in `.env`. Start the single-user launcher.

```sh
pnpm bot:serve
```

In a second terminal from the same checkout, run `pnpm bot "Help me prioritize today's tasks."`. The launcher starts the API and worker and saves local state in `data/personal/`. [Browser app and deployment setup](docs/getting-started.md)

## Demo

[![Hyperbot Chat asks a question and delivers a file](docs/assets/demo.gif)](docs/assets/demo.mp4?raw=true)

## Architecture

`@hyperbot/runtime` manages plugin lifecycle. `@hyperbot/platform` assembles deployment profiles and can be embedded in a TypeScript app. Agent Core provides execution, context compaction, and preference extraction. [Architecture and embedding example](docs/architecture.md)

## Plugins

**Everything is a plugin.** The deployment profile selects the providers that an application uses. The packages below ship with Hyperbot.

| Package | What it provides | Availability |
| --- | --- | --- |
| `@hyperbot/agent-core` | Runs `PersistentAgent`, selects models, compacts conversation history, retrieves Bot memory, and extracts durable preferences through Agent Core. | All profiles. Automatic memory capture is enabled per Bot. |
| `@hyperbot/execution` | Runs the durable task queue and checkpoints. Provides local tools, attachment access, memory tools, group handoff tools, and desktop tools. | Core providers in all profiles. Handoff and desktop tools follow feature settings. |
| `@hyperbot/persistence` | Stores conversations, approvals, Agent Core sessions, Bot memory, and files with SQLite and local file storage. Exposes ports for group routing, delivery, and handoff policy. | Storage in all profiles. Groups and handoff in `application`. |
| `@hyperbot/events` | Notifies consumers after state changes so clients can follow runs and conversations. | All profiles. |
| `@hyperbot/computer` | Supplies an isolated desktop for each Bot, with screen viewing, browser and desktop input, and file transfer. | `personal` and `application` with a Docker image or desktop host configured. |
| `@hyperbot/composio` | Lists connected apps, manages account authorization, exposes authorized app tools to Bots, and handles app triggers. Caches the app catalog locally. | `personal` and `application` with a Composio API key. |
| `@hyperbot/automation` | Dispatches scheduled runs and verifies inbound webhooks. An optional provider lets approved Bots create schedules from chat. | `personal` and `application`. In-chat schedule creation requires a profile extension. |

Add these bundled extensions to a profile when the application needs them.

| Package | Plugin | What it adds |
| --- | --- | --- |
| `@hyperbot/mcp` | `mcpPlugin` | Tools and resources from configured MCP servers. |
| `@hyperbot/skills` | `nativeSkillsPlugin` | Authorized Markdown skills and their resources through Agent Core. |
| `@hyperbot/agent-core` | `nativeAttachmentReaderPlugin` | Local text extraction from attached PDF, Word, and Excel files. |
| `@hyperbot/hooks` | `nativeRunHooksPlugin` | Scoped guidance before model calls and tool restrictions before execution. |
| `@hyperbot/steering` | `nativeSteeringPlugin` | Lets authorized operators add instructions to an in-flight run. |
| `@hyperbot/usage` | `modelCapsPlugin` | Per-server and per-Bot model call and token caps. |

`@hyperbot/http` adds the HTTP API and resumable SSE. `@hyperbot/chat` and `@hyperbot/local-app` provide the optional Chat and Task Workbench interfaces. [Plugin IDs, interfaces, and examples](docs/extensions.md)

| Profile | Use |
| --- | --- |
| `personal` | Default single-user profile with private conversations and optional integrations |
| `minimal` | Private Agent Core execution with memory, files, and local tools |
| `application` | Adds group members, multiple Bots in a conversation, and Bot-to-Bot handoff |

To extend Hyperbot, list an extension module in a JSON profile and start the server with `HYPERBOT_PROFILE` pointing to that file. [Write a tool](docs/extensions.md#example-tool) · [Replace a provider](docs/extensions.md#replace-a-plugin)

## Documentation

- [Getting started](docs/getting-started.md) · [API and SDK](docs/api.md) · [Bot computers](docs/computers.md)
- [Automation and Composio](docs/automation.md) · [Browser acceptance](docs/browser-acceptance.md) · [Operations and CI](docs/operations.md)
- [Documentation index](docs/README.md)
