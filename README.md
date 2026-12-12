<h1 align="center">
  <img src="docs/assets/readme-banner.svg" width="960" alt="Hyperbot">
</h1>

<p align="center"><strong>A lightweight, plugin-based platform for building bot applications.</strong></p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#plugins">Plugins</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<p align="center">
  <a href="https://github.com/Birfy/hyperbot/actions/workflows/ci.yml"><img src="https://github.com/Birfy/hyperbot/actions/workflows/ci.yml/badge.svg?branch=main" alt="Hyperbot CI"></a>
</p>

Each Bot has its own instructions, memory, tools, and Computer. In chat it can search its saved preferences and agreements across conversations. Build on the TypeScript SDK, HTTP API, or resumable SSE. The headless runtime uses openJiuwen Agent Core’s `PersistentAgent` and ships with optional Chat and Task Workbench apps.

<p align="center">
  <a href="docs/assets/demo.mp4?raw=true"><img src="docs/assets/demo.gif" width="760" alt="Hyperbot Chat asks for input and delivers a file"></a>
  <br>
  <a href="docs/assets/demo.mp4?raw=true">Watch the Chat demo</a>
</p>

[Run your first Bot](docs/quickstart.md) · [Build your first SDK app](docs/sdk-first-app.md) · [Install v0.0.2](docs/releases/v0.0.2.md)

## Quickstart

Requires Node.js 24, pnpm 11.25.0, Python 3.12, and an OpenAI-compatible model endpoint with tool calling.

```sh
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

Set `DEEPSEEK_API_KEY` in `.env`, then run `pnpm bot:serve`. The Worker defaults to `deepseek-flash` on the official DeepSeek API. From a second terminal, try `pnpm bot "Help me prioritize today's tasks."` [Run the browser apps](docs/getting-started.md)

## Full local app

One command starts the API, Worker, and Chat UI with web search, webpage fetch, PowerPoint, and a usable sandbox. Without Docker, Hyperbot offers `local_bash` under DeepSeek Harness OS process confinement (bubblewrap/Landlock/Seatbelt). With image `hyperbot-sandbox:python3.12`, Docker `sandbox_python` / `sandbox_bash` are also available. Computer Shell turns on when a desktop image is configured.

```sh
pnpm build && pnpm build:chat
cp -n .env.example .env   # set DEEPSEEK_API_KEY
pnpm full
```

Open the printed Chat URL and sign in with the printed access key. The launcher Bot already has `web_search` and the other bundled tools enabled. The full-local profile offers `local_bash` automatically (no extra Bot grant). Write and desktop actions still ask for approval. Set `HYPERBOT_LOCAL_WORKSPACE` to choose the writable root for `local_bash` (default: process cwd). If no OS sandbox is usable, `local_bash` fails closed and does not run unconfined.

Optional: `docker build -t hyperbot-sandbox:python3.12 packages/sandbox/image` for Docker sandbox tools. Set `HYPERBOT_DESKTOP_IMAGE` for persistent Bot computers, and `HYPERBOT_COMPOSIO_API_KEY` for connected apps.

The full-local profile registers `localBashToolsPlugin` from `@hyperbot/sandbox`, so `pnpm full` offers `local_bash`. Other profiles do not offer it unless one of their extensions registers that plugin. It reuses DeepSeek Harness local process confinement (`@deepseek-ai/dsh-sandbox-local`): Linux bubblewrap or Landlock, macOS Seatbelt, or a Windows restricted token. Default mode is `workspace-write`. If no OS sandbox is usable, the tool fails closed and does not run unconfined. Set `HYPERBOT_LOCAL_WORKSPACE` to the writable root (defaults to the process working directory). Docker `sandbox_python` / `sandbox_bash` remain available when the image is present.

## Plugins

`@hyperbot/runtime` manages plugin lifecycle. `@hyperbot/platform` assembles a profile and embeds the runtime in TypeScript apps. [Architecture and embedding](docs/architecture.md)

| Package | Responsibility |
| --- | --- |
| `@hyperbot/agent-core` | Persistent Agent Core runs, adaptive replies, model selection, context compaction, Bot memory, and local PDF, Word, and Excel reading |
| `@hyperbot/execution` | Durable task queue and recovery, local tools, attachment access, and handoff tools |
| `@hyperbot/memory` · `@hyperbot/memory-sqlite` | Candidate ranking, Bot notes, version history and Chinese-aware full-text search |
| `@hyperbot/persistence` | SQLite conversations, approvals, and checkpoints, plus Bot memory, artifact storage, and group routing policies |
| `@hyperbot/events` | Run and conversation notifications after durable state changes |
| `@hyperbot/sandbox` | Docker sandbox tools when `hyperbot-sandbox:python3.12` is installed, plus host `local_bash` under DSH OS confinement (no Docker required) |
| `@hyperbot/computer` | Per-Bot desktop, screen viewing, browser and desktop input, and file transfer |
| `@hyperbot/composio` | App catalog, account authorization, app tools, and triggers |
| `@hyperbot/automation` | Scheduled runs, inbound webhooks, and opt-in schedule creation from chat |
| `@hyperbot/http` | API and resumable SSE for clients, including the optional `@hyperbot/chat` and `@hyperbot/local-app` interfaces |

<details>
<summary><strong>Optional extensions</strong> · PPTX, MCP, skills, hooks, steering, and usage caps</summary>

| Package | Plugin | Responsibility |
| --- | --- | --- |
| `@hyperbot/computer-shell` | `computerShellPlugin` | Discover an authorized command shell on the Bot’s persistent Computer. [Setup](docs/computers.md#optional-computer-shell) |
| `@hyperbot/pptx` | `pptxPlugin` | Agent Core presentation Skill, editable PowerPoint generation, optional render validation, and Chat downloads. [Setup](docs/extensions.md#powerpoint-file-generation) |
| `@hyperbot/mcp` | `mcpPlugin` | Tools and resources from configured MCP servers |
| `@hyperbot/subagents` | `subagentsPlugin` | Private research and review tasks with resumable waits. [SDK](docs/sdk-guide.md#private-specialists) |
| `@hyperbot/session-search` | `sessionSearchPlugin` | Search earlier private conversations and read a matching turn |
| `@hyperbot/memory-semantic` | `semanticMemoryPlugin` | Optional vector recall alongside Agent Core BM25 |
| `@hyperbot/skills` | `nativeSkillsPlugin` | Grant-scoped Skill metadata, native discovery and on-demand reads |
| `@hyperbot/skills-filesystem` | `filesystemSkillsPlugin` | Refresh approved Skill directories without restarting |
| `@hyperbot/hooks` | `nativeRunHooksPlugin` | Scoped model guidance and tool restrictions |
| `@hyperbot/steering` | `nativeSteeringPlugin` | Custom grants for adding instructions during an active run |
| `@hyperbot/usage` | `modelCapsPlugin` | Server and Bot limits on model calls and tokens |

</details>

<details>
<summary><strong>Profiles and plugin configuration</strong></summary>

- `personal` is the default single-user profile with private chat. Configure a desktop backend or a Composio key to enable those integrations.
- `minimal` keeps private Agent Core runs, Bot memory, files, and local tools.
- `application` adds group members, multiple Bots per conversation, and Bot handoff. It uses the same desktop and Composio configuration as `personal`.

List trusted extension modules in a JSON profile and point `HYPERBOT_PROFILE` to that file. [Write a tool](docs/extensions.md#example-tool) · [Replace a provider](docs/extensions.md#replace-a-plugin)

</details>

## Documentation

[Documentation home](docs/README.md) · [SDK guide](docs/sdk-guide.md) · [Method reference](docs/sdk-reference.md) · [Plugin development](docs/extensions.md) · [Operations](docs/operations.md)
