# Operations

## Configuration

Use [.env.example](../.env.example) as a starting point. Keep secrets in the service's environment or an ignored local file. For independent processes, export configuration as shown in [Getting started](getting-started.md#separate-api-and-worker).

| Area | Variables and defaults |
| --- | --- |
| API | `HYPERBOT_API_TOKEN`, `HYPERBOT_PORT=8701`, `HYPERBOT_DB=data/hyperbot.sqlite`, `HYPERBOT_LOG_LEVEL=info` |
| Worker | `HYPERBOT_WORKER_TOKEN`, `HYPERBOT_WORKER_PORT=8702`, `HYPERBOT_WORKER_URL=http://127.0.0.1:8702`, model ID, API base, and key |
| Execution | `HYPERBOT_MAX_ACTIVE_RUNS=2`, `HYPERBOT_MODEL_ACCEPTS_IMAGES` |
| Desktop | `HYPERBOT_DESKTOP_IMAGE`, `HYPERBOT_DESKTOP_SOCKET`, `HYPERBOT_DESKTOP_TOKEN`, `HYPERBOT_DESKTOP_LIMIT=2`, `HYPERBOT_DESKTOP_IDLE_MS=600000` |
| Apps | `HYPERBOT_API_URL`, `HYPERBOT_CHAT_*`, `HYPERBOT_TASK_*` |
| Connectors | `HYPERBOT_COMPOSIO_API_KEY`, `HYPERBOT_COMPOSIO_TOOLKITS`, `HYPERBOT_COMPOSIO_WEBHOOK_SECRET`, `HYPERBOT_PUBLIC_URL` |
| Customization | `HYPERBOT_PROFILE` |

Create or select a Composio project for your deployment and set its key as a server-side secret in `HYPERBOT_COMPOSIO_API_KEY`. The example environment leaves it blank. Each Chat user links their own account through the deployment’s Composio project.

For discovered toolkits, Hyperbot saves the last successful catalog beside the database as `<database>.composio-catalog.json`. A restart can display that project’s catalog while the API refreshes it in the background. The cache contains app metadata and a project fingerprint. OAuth credentials stay with Composio. Hyperbot stores tool grants in its runtime database.

With a Composio project key and no `HYPERBOT_COMPOSIO_TOOLKITS` policy, the built-in connector discovers the project's apps and loads available tools for each linked account. An explicit toolkit policy restricts the catalog and can designate known read-only tools or configure trigger subscriptions. Hosted authorization sends the user back to `HYPERBOT_PUBLIC_URL`, which defaults to the local API address.

When running long research jobs under load, set `HYPERBOT_WORKER_CONTROL_TIMEOUT_SECONDS=240` on both the API and the Worker. Set it before launching `headless.js serve` to configure both child processes. The setting accepts whole seconds from 1 to 3600. An unset value or 0 selects the per-operation defaults. It controls how long the Worker waits to accept a step, retrieve a receipt, validate a persistent continuation, or collect a finished result. The API allows two additional seconds for the continuation response. Its stream idle timer uses the larger of 95 seconds and the configured wait plus two seconds. Each heartbeat refreshes that timer. The headless launcher allows 120 seconds for the Worker to announce its address.

Keep the worker on loopback. Stop the API before stopping the worker so active work has time to checkpoint. The standalone API gives in-flight work five seconds to drain. The personal launcher allows 25 seconds and manages shutdown order. After the drain window, the API asks the worker to stop remaining executions by execution ID. The [backup CLI](../apps/server/src/backup-cli.ts) and [server entry point](../apps/server/src/main.ts) are also included in the headless candidate.

The execution plugin opens its own ephemeral loopback listener for Agent Core callbacks. Keep the TypeScript runtime and Python worker in the same network namespace so the Worker can reach that listener.

## Installed headless server

Use the [versioned release guide](releases/v0.0.1.md) to download and verify the checksums. Extract the archive with Node 24 and Python 3.12 available. Set `HYPERBOT_HOME` to the absolute extraction path and install the Worker requirements into the archive's virtual environment.

```sh
python3.12 -m venv "$HYPERBOT_HOME/.venv"
"$HYPERBOT_HOME/.venv/bin/python" -m pip install -r "$HYPERBOT_HOME/worker/requirements.txt"
```

Set `HYPERBOT_API_TOKEN`, the Worker model settings and the profile for your deployment. Use an absolute `HYPERBOT_DB` path to keep data independent of the working directory. The launcher generates a private Worker token and chooses an available loopback Worker port by default. Set `HYPERBOT_PYTHON` to use an existing Python environment.

```sh
node "$HYPERBOT_HOME/server/dist/headless.js" serve
node "$HYPERBOT_HOME/server/dist/headless.js" doctor
```

Run `doctor` in a second terminal with the same API token and port. It reports the Worker protocol and installed Agent Core version, the default and discoverable models, and the active plugin IDs and versions. It also lists trusted host route aliases, their model IDs and the allowed tool catalog versions. The check exits unsuccessfully when the Worker or default model catalog is unavailable. The report reads model metadata.

The launcher drains the API before shutting down the Worker. It exits unsuccessfully if either process stops unexpectedly so a service supervisor can restart it. For a client in a separate project, follow the [trusted host example](../examples/trusted-host/README.md).

## Access

Use the deployment administrator to create users, service principals, workspaces, and application registrations. Issue a credential for each application and user pair. Typical scopes are `bots`, `groups`, `computers`, `connections`, and `workspace`. If an application has an origin allowlist, configure the corresponding origin on its SDK and reference-app server.

- **Credential rotation** — create a replacement with `createAppCredential`, deploy it, then call `revokeAppCredential` on the old record. Revocation closes the old credential's streams and computer leases. Disabling the entire application also interrupts its unfinished work.
- **Workspaces** — issue a one-use invitation for a registered application with `inviteWorkspaceMember`. It expires after 24 hours. Accept it with `HyperbotClient.acceptWorkspaceInvitation`. Existing single-workspace installations migrate into a stable default workspace.
- **Service principals** — use `createServicePrincipal` with an optional human operator. Use separate credentials for the automation and the operator. Group access still requires membership. Updating the operator invalidates old computer leases.
- **Sharing** — use `shareBot` or `shareArtifact` to grant access to a specific application and user in the same workspace. Individual artifacts have their own authorization. A bot share grants a limited task and chat capability. Profile, memory, and computer administration stay with the owner.

For bot profile edits, supply the previous `profileVersion` as `expectedVersion`. PNG avatars support up to 256 pixels on the longest side and 40 KiB. For memory changes, use the current entry version to avoid overwriting a concurrent edit.

## Diagnose and recover

Start with `GET /v1/health` and `GET /v1/capabilities`. Check worker readiness and configured features. Use `runSummary` for the current failure stage, run events for prior attempts, and `listResultDeliveries` for delivery problems. Structured server logs include run, bot, attempt, and execution identifiers.

For a paused or interrupted task, verify that the worker, backend version, required memory and attachments, and operator credentials still match. If an external result is unknown, inspect it before starting new work. If only delivery failed, retry that delivery from the saved result.

When access is revoked, the API stops the affected execution or discards its paused continuation. If access is restored and the run summary offers a retry, the new attempt uses the same run ID and receives its own execution ID and approval requests.

## Backup, restore, and migrations

Stop the API and desktop service before offline backup. The portable backup includes SQLite, artifact bytes, optional memory adapter state, and supported desktop profiles. It can be verified before restoration. To include Docker profiles, pass the desktop image to both backup and restore.

```sh
HYPERBOT_DB=data/hyperbot.sqlite HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local \
  pnpm backup create /backup/hyperbot
pnpm backup verify /backup/hyperbot
HYPERBOT_DB=/srv/hyperbot-restored/hyperbot.sqlite HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local \
  pnpm backup restore /backup/hyperbot
```

Use an empty target directory and a compatible desktop archive adapter. To switch memory or artifact providers, load the original provider while creating the backup and load the new provider while restoring. Keep the original directory until you have opened and checked the restored deployment. The server migrates SQLite on startup. To migrate offline, set the API and worker credentials and run `node apps/server/dist/main.js --migrate-only`.

## Verification and CI

```sh
pnpm build
pnpm test
pnpm test:performance
pnpm --filter @hyperbot/chat exec playwright install chromium
pnpm build:chat && pnpm test:chat
pnpm build:task && pnpm test:task
docker build -t hyperbot-desktop:test apps/computer-image
pnpm test:desktops
```

Use `HYPERBOT_TEST_PYTHON` to select a Python interpreter that has the worker requirements installed. The browser tests write screenshots and traces to `test-results/`. The headless performance baseline records startup, idle resources, queue receipt, event delivery, replay, and two-bot concurrency. CI checks a 300 ms p95 queue receipt and a 1 s p95 for the first running state. Provider and desktop timings are reported independently.

| Workflow | Coverage |
| --- | --- |
| [CI](../.github/workflows/ci.yml) | Core and SDK contracts, browser workflows, Linux desktop isolation, and performance |
| [Trusted integration](../.github/workflows/integration.yml) | Official DeepSeek API, real Composio reads, desktop tests, and the full group acceptance |
| [Release candidate](../.github/workflows/release.yml) | CI and integration on the candidate SHA, clean headless install, v1 database migration, older SDK compatibility, and independently built extensions |

Set `DEEPSEEK_API_KEY` and run `pnpm test:deepseek` to verify clarification, memory, approval, recovery, and input boundaries through the official DeepSeek API. Run `pnpm test:composio` with the configured Composio test account for the real read-only smoke scenario.

### Computer Use and connector evidence

The Computer Use job publishes `computer-use-integration-evidence` for the real Linux Chromium handback and isolation cases (`INT-01` and `INT-02`). Reference Chromium publishes `composio-gmail-integration-evidence` for the simulated app catalog, verified Gmail callback, approved read, empty result, decline, and revocation (`INT-03`–`INT-07`). The GitHub toolkit is the second Composio app. Its `INT-08` live case verifies one [repository metadata read](https://docs.composio.dev/toolkits/github) from a dedicated account through Agent Core. The read is bound to the configured repository and only the selected app, Bot, and group can use it. The unscoped and revoked attempts must make zero provider calls.

In the `composio` Actions environment, configure the secret `HYPERBOT_COMPOSIO_API_KEY` and the variables `HYPERBOT_COMPOSIO_LIVE_ACCOUNT_ID`, `HYPERBOT_COMPOSIO_LIVE_USER_ID`, `HYPERBOT_COMPOSIO_LIVE_AUTH_CONFIG_ID`, and `HYPERBOT_COMPOSIO_LIVE_REPO` (`owner/repo`). Use a dedicated test account and test repository. Run the Composio workflow from `main` for the live check. It also runs in trusted Nightly. Local runs can use the same environment variables or a local `.env`.

The `composio-github-integration-evidence` artifact distinguishes `passed`, `unsupported` (the provider catalog lacks the read tool), `credential_blocked` (missing configuration, inactive account, or an authentication or permission response), and `failed`. A configured case that cannot complete fails the job. The public integration reports contain fixed scenario IDs, provider, backend, execution mode and outcome. They contain no account IDs, response bodies or message content.

### GAIA-style workflow acceptance

Run `pnpm test:gaia` for four original scenarios with exact answers or executable grading, inspired by GAIA. The suite starts the Python worker and TypeScript API with temporary SQLite storage. CI runs it with fixture providers as part of the regular regression suite. [GAIA paper](https://proceedings.iclr.cc/paper_files/paper/2024/hash/25ae35b5b1738d80f1f03a8713e405ec-Abstract-Conference.html)

| Scenario | Acceptance criteria |
| --- | --- |
| L1 code delivery | Read the attached requirements, request approval, resume after an API restart, and deliver a JavaScript artifact that passes five invoice tests. |
| L1 web lookup | Use Web Search to retrieve the official Python documentation, answer with the correct argument name, and cite a URL returned by the tool. |
| L1 mail lookup | Keep the inbox tool unavailable until a grant exists. Find the exact shipment reference in the confirmed message among decoys. |
| L2 mail and file | Read the connected inbox and attached catalog, calculate the total, return the exact reference and amount, then verify revocation removes the mailbox tool. |

The scenarios use a local model fixture by default. Set `HYPERBOT_GAIA_LIVE_WEB=1` to call DeepSeek Search using `DEEPSEEK_API_KEY`. The inbox contains synthetic messages. Run `node --test apps/chat/test/gaia.test.mjs` to repeat all four workflows in Chromium through the actual Chat interface. The separate Composio smoke test verifies a real connected GitHub account. The desktop, automation, group handoff, Bot memory, and attachment tests run in their existing suites.

The trusted integration uses GitHub environments `deepseek`, `composio`, and `live-acceptance`. Set the repository Actions secret `DEEPSEEK_API_KEY` for official inference and search. The full group test requires a dedicated GitHub test repository, the Composio account, authorization config and enabled commit trigger, and a GitHub token with write access scoped to that repository. The read-only group scenario uses a signed fixture event and never creates a repository commit.

The trusted integration summary records live passes, live failures and scenarios skipped because configuration is missing. A configured scenario must pass the provider checks. The release candidate requires CI, the advanced SDK E2E suite, and the headless distribution and previous SDK checks. It runs configured DeepSeek and read-only Composio checks. The separate live GitHub write scenario runs only in the trusted integration workflow outside the release gate. Gmail acceptance uses the Chromium fixture in reference E2E.

```sh
HYPERBOT_LIVE_GROUP_CONNECTOR_READ=1 node --env-file=.env.composio --test \
  --test-name-pattern='^DeepSeek and read-only Composio' tests/live/desktops.test.mjs
```

See [the setup preflight](../tests/live/check-group-setup.mjs) and [workflow environment variables](../.github/workflows/live-group.yml) for the real-event scenario. Run it only against the dedicated test repository.

## Interpreting release evidence

The GAIA workflow retains the first-pass score, requires real model usage for all 165 cases and checks rendered Chat output against the stored answer for every successful run. A failure before scoring leaves the score unknown. The trusted integration gate exports a `ci-gates-reports` artifact. Each named suite identifies fixture or live execution and reports a pass, failure or unverified run. Missing credentials and excluded live scenarios remain visible.

Candidate CI evidence must come from a successful push of the exact commit to `main` in this repository. A candidate waits for an in-progress main CI. Failed CI blocks publication. If the run or its required artifacts are unavailable, the candidate runs a full CI. The packaged-install job can build concurrently and publication still requires all gates. For a release, five overlapping HX results link back to the original Chat or headless JUnit record. In scheduled integration, Chat supplies HX-01 and HX-05 from that night's run and the advanced suites execute HX-47, HX-54 and HX-56 themselves.

To publish a version, dispatch the release workflow on main with the matching package version in `publish_version`. The release gate checks the archived server, separately installed SDK, prior SDK and independently built extensions. Publication attaches the verified archives, individual SDK packages and checksum manifest to the tested commit. Leaving the version input empty produces a candidate.
