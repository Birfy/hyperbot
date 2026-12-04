# Developing Hyperbot

Hyperbot is a headless Bot application platform. **Everything is a plugin.** Keep platform capabilities usable by an SDK client or an embedded host with both reference apps omitted. Follow the [development goal](docs/development-goal.md) for the roadmap and the [architecture](docs/architecture.md) for package ownership.

## Where a change belongs

| Change | Start here |
| --- | --- |
| Plugin lifecycle or profile selection | `@hyperbot/runtime` resolves typed services and disposes plugins. `@hyperbot/platform` assembles profiles for the embedded host and server. |
| Agent behavior | `packages/agent-core/worker/` integrates Python openJiuwen `PersistentAgent`. Reuse its execution, steering, tool discovery and context compaction mechanisms. The TypeScript adapter lives in the same package. |
| Tools, runs or stored state | Put capability logic in its owning `@hyperbot/*` package. `@hyperbot/execution` handles durable runs and tool dispatch. `@hyperbot/persistence` owns SQLite migrations and transaction boundaries. |
| Public API or user interaction | Put shared wire types in `@hyperbot/contracts`, routes and SSE in `@hyperbot/http`, and client methods in `@hyperbot/sdk`. Chat and Task Workbench consume those interfaces. Shared reference-app behavior belongs in `@hyperbot/local-app`. |

## Adding or replacing a capability

1. Look for an existing service or contribution in the owning package. For a new extension point, expose a typed contract through a public package export. Use the workspace’s strict TypeScript and NodeNext imports. Keep optional dependencies in the capability package so the minimal embedded install can run without them.
2. Declare the plugin's `id`, `version` and service dependencies. In `activate`, resolve required services with `host.require`, optional ones with `host.get`, and register cleanup with `host.onDispose`. Test cleanup on partial startup when the plugin owns a process, connection or subscription.
3. Use a `ServerExtensionV1` module and a profile to add or replace the provider. Keep the kernel and launchers independent of provider choices. For a replacement used by persisted runs, preserve its service contract and version the binding when its behavior becomes incompatible. Exercise both the enabled profile and the minimal profile with the capability omitted. See [extension examples](docs/extensions.md).

## Contracts and recovery

- Validate public input at the host boundary. Scope tools, files, memory and connector access to the authorized identity and conversation. Tool discovery advertises capabilities; the host checks grants and approvals at execution. A group handoff runs under the receiving Bot's identity.
- Preserve run IDs, attempt bindings, idempotency keys and event cursors across retries and restarts. Publish notifications after the state transaction commits. If file or message delivery fails after execution succeeds, retry delivery using the saved result.
- For a public API change, update the affected types, route, SDK and [API documentation](docs/api.md) together. Preserve stable error codes and cover callers that read existing data. For a private Worker protocol change, update the shared schema, both language implementations and their shared fixtures. See the [cross-language protocol test](tests/worker-protocol.test.mjs).

## Verifying a change

Use Node.js 24, the pnpm version pinned in `package.json`, and Python 3.12. Follow the [quickstart](README.md#quickstart) to install the Worker dependencies. Run `pnpm install --frozen-lockfile` and `pnpm build` from the repository root. Tests import compiled packages from `dist`, so rebuild after TypeScript changes.

| Changed surface | Local check |
| --- | --- |
| Runtime, profile, SDK or Worker | Start with the affected Node test, e.g. `node --test tests/profiles.test.mjs` or `node --test tests/worker-protocol.test.mjs`. Use `pnpm test` for the root suite. |
| Chat or Task Workbench | Run `pnpm build:chat && pnpm test:chat` or `pnpm build:task && pnpm test:task`. Exercise the changed interaction through the reference app. |
| Docker Sandbox, desktop or external integration | Use the matching system test and its setup in the [CI workflows](.github/workflows). Cover the externally visible outcome, such as a file downloaded from the original chat or a run resumed after approval. |

For a bug fix, add a regression case at the first public boundary that exposes the failure when existing tests miss it. Keep PR checks reproducible with fixtures. Use the trusted live workflows for provider acceptance and Nightly for the official 165-question GAIA run. Constrain answer format in the prompt and score the delivered reply. Report first-pass scores separately from retries and infrastructure failures. Keep credentials, private fixtures, and raw live-provider or evaluation traces out of commits and public logs.

## Maintaining documentation

Write repository documentation in English. Use the root README for orientation and the [documentation home](docs/README.md) for navigation. Keep first-run tutorials focused on a verifiable outcome. Put task-specific procedures in guides, package responsibilities in the architecture document, public signatures in the SDK reference, and version-specific installation or compatibility information in release notes. Link to the authoritative page when several workflows share a concept.

When a public interface changes, update the usage guide and rebuild the SDK before running `pnpm docs:sdk`. The external-client tutorial runs against the packaged server and SDK in release acceptance. Preserve scenario IDs, fixture conditions and expected outcomes when editing the acceptance catalog. Document which checks used a fixture, an external service or a real desktop, and identify any skipped coverage.
