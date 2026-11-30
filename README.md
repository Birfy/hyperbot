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

**Everything is a plugin.** A profile selects replaceable providers for tools and skills, context and memory, files, Bot desktops, Composio, group chat and handoff, schedules, and webhooks. Enable MCP tools through the same profile. [Plugin interfaces and examples](docs/extensions.md)

| Profile | Use |
| --- | --- |
| `personal` | Default single-user Bot with private conversations |
| `minimal` | Private Agent Core execution with memory, files, and local tools |
| `application` | Groups, automation, and optional desktop and Composio providers |

To extend Hyperbot, list an extension module in a JSON profile and start the server with `HYPERBOT_PROFILE` pointing to that file. [Write a tool](docs/extensions.md#example-tool) · [Replace a provider](docs/extensions.md#replace-a-plugin)

## Documentation

- [Getting started](docs/getting-started.md) · [API and SDK](docs/api.md) · [Bot computers](docs/computers.md)
- [Automation and Composio](docs/automation.md) · [Browser acceptance](docs/browser-acceptance.md) · [Operations and CI](docs/operations.md)
- [Documentation index](docs/README.md)
