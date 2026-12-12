# Getting started

For a pinned prebuilt Linux x64 server and standalone client packages, follow the [release install guide](releases/v0.0.2.md).

## Full local app

After the [quickstart](../README.md#quickstart) build and `pnpm build:chat`, run `pnpm full` to start the API, Worker, and Chat with web search and the other bundled plugins. `local_bash` is available without Docker; build `hyperbot-sandbox:python3.12` only if you also want the Docker sandbox tools. Details are in the [README](../README.md#full-local-app).

## Personal bot

Complete the [quickstart](../README.md#quickstart) and keep `pnpm bot:serve` running. Each `pnpm bot` command uses the same private conversation. The launcher generates local credentials and starts the API and worker on loopback. Set `HYPERBOT_PERSONAL_DIR` to choose a data directory, or `HYPERBOT_PYTHON` to select a different Python 3.12 executable.

The terminal displays clarification questions and write approvals. If you leave a task pending, run `pnpm bot --resume <run-id>` to return to it. When using an existing endpoint, set `HYPERBOT_API_URL` and `HYPERBOT_API_TOKEN`. Set `HYPERBOT_BOT_ID` when multiple bots are available.

## Separate API and worker

Install and build as in the quickstart. Set these values in your ignored `.env` file before starting the services.

| Variable | Use |
| --- | --- |
| `HYPERBOT_API_TOKEN` | Deployment administrator credential. Generate a random value with `openssl rand -hex 32`. |
| `HYPERBOT_WORKER_TOKEN` | Shared secret for the API and worker. Generate a separate random value. |
| `DEEPSEEK_API_KEY` | API key for the official DeepSeek endpoint. |
| `HYPERBOT_MODEL`, `HYPERBOT_MODEL_URL`, `HYPERBOT_MODEL_KEY` | Deployment overrides for the model ID, API base URL, and explicit endpoint credential. |
| `HYPERBOT_DB` | Optional SQLite path. The default is `data/hyperbot.sqlite`. |
| `HYPERBOT_PROFILE` | Optional startup profile. Use `personal`, `minimal`, `application`, or a local [JSON profile](extensions.md#profiles). |

Export the configuration in each terminal. The standalone API, worker, and reference apps read their process environment.

```sh
set -a
. ./.env
set +a
.venv/bin/python packages/agent-core/worker/worker.py
```

Start the API in a second terminal.

```sh
set -a
. ./.env
set +a
pnpm start
```

The API defaults to `127.0.0.1:8701` and the worker to `127.0.0.1:8702`. To change the worker address, set `HYPERBOT_WORKER_PORT` on the worker and `HYPERBOT_WORKER_URL` on the API. Start with the default `personal` profile for private conversations. Select `HYPERBOT_PROFILE=application` for group chat and shared workspaces.

## Browser applications

Create an application and a credential for a human user. For a local development instance, use the built SDK from a Node.js shell script in the repository root.

```js
import { HyperbotClient } from "./packages/sdk/dist/index.js";

const admin = new HyperbotClient("http://127.0.0.1:8701", process.env.HYPERBOT_API_TOKEN);
const user = await admin.createUser("Local operator");
const app = await admin.createApplication("Local Chat", ["bots", "groups", "computers", "connections"]);
const token = await admin.issueAppCredential(app.id, user.id);
console.log(token);
```

Run the script with `node --env-file=.env your-script.mjs`. Store the resulting token server-side in `HYPERBOT_CHAT_CREDENTIAL`. Generate a separate `HYPERBOT_CHAT_ACCESS_KEY` for browser sign-in. For the Workbench, register a second app for the same user and set `HYPERBOT_TASK_CREDENTIAL` and `HYPERBOT_TASK_ACCESS_KEY`. Give each application only the scopes it needs.

Export `.env` in the terminal that starts each app, as shown above.

| App | Start | Open |
| --- | --- | --- |
| Chat | `pnpm build:chat && pnpm chat` | [localhost:8710](http://127.0.0.1:8710) |
| Task Workbench | `pnpm build:task && pnpm task` | [localhost:8720](http://127.0.0.1:8720) |

In Chat, create a bot or group, use `@` to mention bots, and open **Needs attention** for approvals, questions, and computer requests. In the Workbench, create a standalone task or link it to a private conversation, inspect its execution history, and download delivered files. Two apps authorized for the same user can work on the same task.

**Connected apps** is available by default in the personal and application profiles for Chat credentials with the `connections` scope. Set `HYPERBOT_COMPOSIO_API_KEY` on the Hyperbot server using a key from your own Composio project to load its app catalog. Each user authorizes their own connected accounts in Chat. Connect an app, then search its authorized tool list and grant selected tools to a Bot. A grant can apply to private conversations or a selected group. Discovered tools require approval for each execution. Toolkits that require custom authentication need a Composio project auth configuration before they can be connected. [Server settings](operations.md#configuration)

For a private Gmail lookup, ask your Bot to search for specific messages. The conversation shows the query and opens Composio authorization if the Gmail account needs to be connected. Choose **Search once** to run that query and continue the existing task.

### Multiple users

The reference apps default to a single access key. To allow multiple users, issue each user an application credential and generate an independent access key. Put the entries below in a server-side JSON file and set its absolute path as `HYPERBOT_CHAT_ACCOUNTS_FILE` or `HYPERBOT_TASK_ACCOUNTS_FILE`.

```json
[
  { "credential": "<app credential for Alice>", "accessKey": "<access key for Alice>" },
  { "credential": "<app credential for Bob>", "accessKey": "<access key for Bob>" }
]
```

The plugin keeps browser sessions in memory. Users sign in again after a plugin restart. Bot profiles, memberships, and conversations remain in the base.

## Model providers

With `DEEPSEEK_API_KEY` set, the Worker defaults to `https://api.deepseek.com` and `deepseek-flash`. When migrating an existing deployment, clear any previous `HYPERBOT_MODEL_URL`, `HYPERBOT_MODEL`, and `HYPERBOT_MODEL_KEY` settings so the official defaults take effect. For an explicit OpenAI-compatible endpoint, set all three overrides with a credential for that endpoint. Set `HYPERBOT_MODEL_ACCEPTS_IMAGES=0` for a text-only model or `1` for a vision-capable model. Official `deepseek-flash` supports images. [DeepSeek API documentation](https://api-docs.deepseek.com/)
