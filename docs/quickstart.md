# Run your first Bot

This tutorial starts a single-user Bot from the v0.0.2 source on macOS or Linux. You will send a message, continue the same conversation and locate the next integration point. For the prebuilt Linux x64 server, follow the [release installation procedure](releases/v0.0.2.md).

## Prerequisites

Install Git, Node.js 24, pnpm 11.25.0 and Python 3.12. Obtain a credential for a model that supports tool calling. The default configuration uses the official DeepSeek endpoint. Model overrides are listed under [Separate API and worker](getting-started.md#separate-api-and-worker).

## Start the personal service

```sh
git clone --branch v0.0.2 https://github.com/Birfy/hyperbot.git
cd hyperbot
pnpm install --frozen-lockfile
pnpm build
python3.12 -m venv .venv
.venv/bin/python -m pip install -r packages/agent-core/worker/requirements.txt
cp -n .env.example .env
```

Set `DEEPSEEK_API_KEY` in the local `.env` file. Run `pnpm bot:serve` in this terminal. The personal launcher creates local credentials and starts the API and Worker on loopback. Keep that process running.

## Send and resume a message

In a second terminal, open the repository directory and run:

```sh
pnpm bot "Suggest a short heading for my weekly release notes."
pnpm bot "Use that heading in a one-sentence introduction."
```

Both commands use the same private conversation. The second answer should use the first heading. If a tool requests input or permission, the terminal shows the pending action. Use `pnpm bot --resume <run-id>` to return to a waiting task in a later terminal session.

## Choose your next step

| Goal | Configuration | Verify |
| --- | --- | --- |
| Open Chat or Task Workbench | [Register the application and issue its credential](getting-started.md#browser-applications). | Sign in with the app's access key and open a conversation. |
| Build a custom client | [Run the SDK tutorial](sdk-first-app.md). | The example reads its finished reply from the conversation snapshot. |
| Use Bot memory | [Save a note or enable capture](sdk-guide.md#memory-and-context). | Open a new conversation with the same Bot and inspect the recalled context. |
| Add members and Bots to a group | Start the API with the application profile and follow [Group routing](api.md#groups-and-handoffs). | Observe each Bot's reply under its own identity. |
| Enable code execution | Build the [Sandbox image](sandbox.md) before starting the service. | Run a calculation with the desktop asleep. |
| Read mail or schedule a task | [Configure Composio and automation](automation.md). | Connect the user's account or inspect the first scheduled occurrence. |

If startup fails, check model configuration and Worker health in [Operations](operations.md). If a Bot reports few tools, inspect the loaded profile, Bot grants and connected account. Deferred tools expose their schemas after discovery. See [Errors and recovery](errors.md) for file and delivery failures.
