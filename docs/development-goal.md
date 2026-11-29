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
4. In CI, start the minimal profile without connector, desktop, or UI modules. Start the full profile with bundled providers. Load an independent third-party plugin and replace built-in implementations without editing the launcher or kernel. Exercise restart and failure recovery for replaced providers and verify existing stored runs and SDK clients. Validate each batch against the real Huawei ModelArts `deepseek-v4.1-flash-1017` API and GitHub CI. The separate real GitHub write acceptance remains skipped at the user's request.

The workspace now has separate runtime, Agent Core, Computer, Composio, automation, persistence, execution, and HTTP packages. Identity, authorization, group routing, handoff and delivery providers join the runtime as typed services. Continue moving approvals, sessions, and remaining extension slots into the plugin graph.
