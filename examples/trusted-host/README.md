# Trusted host example

The client owns its conversation history, task IDs and access credential. The profile installs a model route and a versioned catalog with a scoped tool that reads the host's Atlas project status. Agent Core uses `tool_search` to discover the tool and load its schema on demand. The server and client run in separate directories and share the HTTP execution contract.

Use the [headless archive](../../docs/operations.md#installed-headless-server) and the SDK and contracts tarballs from the same candidate. In a separate Node 24 project, install the two tarballs. Point pnpm at your local contracts archive for the SDK dependency.

```yaml
# pnpm-workspace.yaml
overrides:
  "@hyperbot/contracts": "file:./hyperbot-contracts-0.1.0.tgz"
```

```sh
pnpm add ./hyperbot-sdk-0.1.0.tgz ./hyperbot-contracts-0.1.0.tgz
cp "$HYPERBOT_HOME/server/examples/trusted-host/client.mjs" .
export EXAMPLE_HOST_STATE="$PWD/host-state"
```

Start the headless server with `HYPERBOT_PROFILE=minimal`. Use the same database for provisioning and execution. From the client project, set `HYPERBOT_API_URL` if you chose a different port, then run:

```sh
node client.mjs provision
printf '%s\n' 'Atlas is ready for review.' > "$EXAMPLE_HOST_STATE/status.txt"
```

Provisioning uses `HYPERBOT_API_TOKEN` to create the application, service principal, and Bot. Keep `host-state/token` private. The server extension reads `host-state/binding.json` and `host-state/status.txt`.

Restart the headless server with the following profile and the same absolute `EXAMPLE_HOST_STATE`. Set `EXAMPLE_MODEL`, `EXAMPLE_MODEL_URL` and `EXAMPLE_MODEL_KEY` to the host's OpenAI-compatible gateway settings. The Worker still uses its own default model configuration for ordinary Bot runs.

```sh
export HYPERBOT_PROFILE="$HYPERBOT_HOME/server/examples/trusted-host/profile.json"
node "$HYPERBOT_HOME/server/dist/headless.js" serve
```

Run the client with an external task ID. Each event prints a replay cursor. To reconnect, run the same command with the last cursor. Submitting the same external ID and payload returns the original execution.

```sh
node client.mjs run atlas-task
node client.mjs run atlas-task 12
```
