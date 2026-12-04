# Hyperbot documentation

Hyperbot is a headless platform for applications that need persistent Bots. A TypeScript host manages identity, conversations, files and delivery. A Python Worker runs openJiuwen Agent Core. The Chat and Task Workbench apps use the same public interfaces as an external SDK client.

## Start here

| If you are… | Follow this path | First verifiable result |
| --- | --- | --- |
| Trying Hyperbot locally | [Run your first Bot](quickstart.md) → [configure Chat](getting-started.md#browser-applications) | A reply in your private conversation |
| Building an application | [First SDK application](sdk-first-app.md) → [SDK guide](sdk-guide.md) → [method reference](sdk-reference.md) | A saved reply that your application can retrieve after reconnecting |
| Adding a capability | [Architecture and package ownership](architecture.md) → [extension guide](extensions.md) | A tool or replacement provider active in a selected profile |
| Operating a deployment | [Install v0.0.1](releases/v0.0.1.md) → [deployment and recovery](operations.md) | A verified archive, a healthy Worker and a recoverable database |
| Contributing a change | [Development conventions](../AGENTS.md) → [acceptance tests](browser-acceptance.md) | A change exercised through its public entry point |

## Understand the runtime

Read [Core concepts](concepts.md) for the relationship between a Bot, a conversation, a run, an attempt and a delivered result. The [architecture](architecture.md) describes the runtime, individual packages, profiles and embedding. The [development goal](development-goal.md) records architectural direction.

## Integrate a capability

| Capability | Guide | Reference |
| --- | --- | --- |
| Bot instructions, memory and context | [Configure a Bot and inspect its run](sdk-guide.md#bot-instructions-and-model-selection) | [SDK methods](sdk-reference.md) |
| Files, images and editable presentations | [Upload and deliver files](sdk-guide.md#files-and-delivery) | [PowerPoint plugin](extensions.md#powerpoint-file-generation) |
| Group members, mentions and Bot handoff | [Group routing](api.md#groups-and-handoffs) | [HTTP API and SDK](api.md) |
| Search, connectors and scheduled work | [Web search](extensions.md#web-search) · [Composio, webhooks and schedules](automation.md) | [Setup and credentials](getting-started.md) |
| Code execution and desktop control | [Offline Sandbox](sandbox.md) · [persistent Bot computers](computers.md) | [Desktop export errors](errors.md#desktop-file-export) |
| Host-owned history or tools | [Trusted host execution](api.md#trusted-host-execution) | [Standalone host example](../examples/trusted-host/README.md) |

## Verify and operate

Use [Errors and recovery](errors.md) for a failed request, run or delivery. Use [Operations](operations.md) for backup, restore, upgrades and release evidence. [Browser and SDK acceptance](browser-acceptance.md) describes the available suites, commands and recordings. The [advanced scenario catalog](advanced-browser-benchmark.md) defines product acceptance criteria. The [official GAIA evaluation](benchmarks/gaia-2023/README.md) documents a separate 165-question benchmark and its scoring method.

Release-specific installation commands and compatibility notes live in the [v0.0.1 release guide](releases/v0.0.1.md). When deploying a tagged release, read the documentation at that tag.
