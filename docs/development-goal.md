# Hyperbot development goal

Build Hyperbot as a lightweight, headless bot application platform with default single-user operation and optional reference applications. Use Python openJiuwen Agent Core for agent execution and its native capabilities. Preserve the existing TypeScript SDK, permissions, persisted data, and run recovery.

## Everything is a plugin

Follow DeepSeek Harness's composition model. The kernel loads a profile, validates typed service dependencies, starts providers in dependency order, and unwinds their effects on shutdown or failure. The same contracts apply to built-in and external providers. Public contracts define permission, idempotency, persistence, and recovery invariants for their implementations. [DeepSeek Harness architecture](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md)

Organize the whole repository around one base package, `@hyperbot/runtime`, and independently buildable and packable `@hyperbot/*` capability plugins. The runtime owns generic composition, service resolution, and lifecycle. Capability packages depend on the runtime or public contracts and may declare dependencies on specific capabilities. Applications load profiles and start transports. Move implementations directly to their owning packages and update their consumers to import those packages. Keep public SDK behavior and persisted data usable through each migration.

Move capability implementations into independently installable and replaceable modules. This includes the Agent Core adapter, sessions and run orchestration, storage, identity and authorization, approvals, typed events, model selection, context compaction, Bot memory, tools and Skills, Computer and CUA, connectors and MCP, scheduling and webhooks, group routing and handoff, files and delivery, and application transports and UI. Profiles choose providers. The default profile supplies single-user behavior. Remove superseded launchers, configuration keys, and import paths as their replacements land.

New capabilities enter through the plugin host. A profile can remove optional modules, replace built-ins, and add a downstream module through published interfaces. Require explicit dependency and version declarations for components tied to durable runs. Drain active work before changing a deployed composition. Protect the existing scope, approval, idempotency, and recovery guarantees across swaps. Use a single composition entry for capability configuration.

## Delivery and acceptance

1. Publish plugin and service contracts, dependency ordering and lifecycle cleanup. Migrate the Agent Core adapter, model directory, context policy, and Bot memory policies first.
2. Move API transports, sessions and run state, authorization, approvals, storage, tools, Computer, connectors, scheduling, webhooks, group routing, handoff, and delivery behind the same composition mechanism. Expose named minimal and application profiles. Move applications directly to the new composition and retain access to existing Bot data.
3. Use the plugin host to finish native context compaction and Bot memory governance, model selection, Skills and restricted hooks, generic MCP and the application scheduling adapter, in-flight steering, usage and limits, controlled group delegation, conversational automation and follow-ups, and file reading. Memory stays scoped to each Bot.
4. In CI, start the minimal profile without connector, desktop, or UI modules. Start the full profile with bundled providers. Load an independent third-party plugin and replace built-in implementations without editing the launcher or kernel. Exercise restart and failure recovery for replaced providers and verify existing stored runs and SDK clients. Validate each batch against the official DeepSeek API with `deepseek-flash` and GitHub CI. The live GitHub write scenario requires a dedicated test repository and is excluded from release acceptance.

The workspace now has separate runtime, Agent Core, Computer, Composio, automation, persistence, execution, and HTTP packages. Identity, authorization, group routing, handoff and delivery providers join the runtime as typed services. Profiles now compose Agent policies, tools, attachment readers, storage adapters, Computer backends, and connector transports through the same graph. Conversation, session, and approval storage providers are independently selected while sharing the SQLite transaction boundary. `HYPERBOT_PROFILE` selects the composition and replaces the legacy extension and feature configuration.

The optional `@hyperbot/skills` package grants individual Bots read access to operator-curated `SKILL.md` documents and attached text resources. The Agent Core worker uses its native Skill discovery and reader. The optional `@hyperbot/hooks` package supplies scoped guidance and tool restrictions through native Agent Core rails. The optional `@hyperbot/mcp` package grants Bot access to selected tools and text resources through Agent Core over Streamable HTTP, SSE, or local stdio. It binds approval to the active tool definition. The optional `@hyperbot/steering` package allows authorized task owners to submit additional text to an active PersistentAgent run and read durable delivery receipts. Agent Core execution and built-in helpers report model usage, and the optional `@hyperbot/usage` package configures model caps.

`@hyperbot/automation` can grant selected Bots a native Agent Core tool for proposing one-time or recurring follow-ups. The schedule and approval outcome are committed together, and the scheduler returns results to the original chat or group.

The optional native attachment reader in `@hyperbot/agent-core` extracts PDF, DOCX, and XLSX text through the versioned attachment reader port and the authorized `read_artifact` tool.

The runtime profile selects independent providers for local tools, Bot memory proposals, attachment reading, group handoff, and desktop tools. `@hyperbot/execution` assembles those providers for the run queue and preserves the bundled tools' durable bindings across upgrades.

Computer management and the connector gateway activate as independent services in the profile. Each resolves its selected backend or transport and retains its provider identity for durable work.

Schedule polling and automatic memory capture have independent background runner services. The HTTP adapter supplies readiness and shutdown signals. The same runners can execute in a runtime profile without starting an HTTP app.

The execution queue owns wakeups, stale-run recovery, continuation compatibility, and draining. The profile disposes of its queue before the run store. An embedding can start the queue without an HTTP app.

The Agent Core state channel is a separate execution plugin. An embedding can execute native tasks and resume persisted approvals with the public API omitted.

The Computer manager initializes, reconnects, and maintains per-Bot desktops through the profile lifecycle. The public API consumes the manager as a service, and embedded Agent Core tasks can use the same desktop tools without it.

The context plugin selects the history budget alongside its versioned policy. The run records the budget and applies it to Agent Core compaction and fallback history.

The `@hyperbot/events` package makes notifications independently replaceable. SQLite publishes topics after commit. Subscribers keep their authorized durable cursors and continue polling if the notification transport fails.

`@hyperbot/platform` assembles the built-in profile for both embedders and the public API launcher. The same execution session starts and drains the queue, schedules, automatic memory capture, and private Worker channel in each host.

The profile resolves a runtime store factory before migration or activation. Execution and transport consumers use the public state operations. The bundled SQLite factory keeps its schema and transaction-bound state providers, and a replacement can open its own backend.

The minimal embedded deployment runs without the task sandbox, desktop host, Composio SDK, HTTP adapter, and reference applications installed. The shared desktop validation lives in the lightweight protocol package. CI deploys the base without optional dependencies and runs a task through the native Worker. The trusted DeepSeek workflow exercises that installation with the official API.

The server and embedded runtime share the `personal` default. Operators choose the `application` profile for group chat and shared workspaces. Profile switching retains the stored conversations and group records.

Bot memory uses Agent Core's long-term memory extractor, semantic conflict checker, and in-memory BM25 ranker. Hyperbot keeps each Bot's memory in SQLite and owns eligibility, authorization, provenance, and version-checked writes. Profiles can replace storage, recall, and capture independently. The default profile has no project memory or separate memory service.

Reuse Agent Core components for memory processing when they preserve the Bot's authority boundary and fit the default profile. Keep the Worker adapter responsible for passing the already authorized notes to the current execution. Evaluate a native memory rail or backend as an optional provider if it can apply the same recall scope, opt-in capture, and write rules.
