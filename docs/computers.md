# Bot computers

A bot gets a stable computer identity. The Docker backend gives each bot a separate volume and network. Chromium sessions, sign-ins, and downloads persist on its volume across sleep and wake. The API exposes the same resource to authorized applications.

## Run the desktop backend

On a Linux host, provision Docker with resource control and build the pinned desktop image.

```sh
docker build -t hyperbot-desktop:local apps/computer-image
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local pnpm start
```

Start the worker and export the API's credentials as described in [Getting started](getting-started.md#separate-api-and-worker). The default capacity is two active computers and ten minutes of idle time. Set `HYPERBOT_DESKTOP_LIMIT` and `HYPERBOT_DESKTOP_IDLE_MS` to tune these. `HYPERBOT_DOCKER_COMMAND` can select a different Docker client path.

### Dedicated desktop host

Run the desktop service separately to restrict Docker access to that process. Set the same absolute `HYPERBOT_DESKTOP_SOCKET` path and `HYPERBOT_DESKTOP_TOKEN` on both the API and desktop service. Put the socket in a private, operator-owned directory. Use a desktop credential distinct from the API and worker secrets. Match capacity settings on both processes.

```sh
HYPERBOT_DESKTOP_IMAGE=hyperbot-desktop:local pnpm desktop
```

Start the API in another terminal with the shared socket settings. If the host reconnects, the server rediscovers running containers and invalidates old takeover leases. It rechecks the backend revision before resuming pending desktop work. Back up and sleep computers before upgrading the image. Their identities and profiles reside in SQLite and the named volumes.

## Tools

An owner enables desktop tools per bot with `setBotTool`. Use a model endpoint that supports tools. Set `HYPERBOT_MODEL_ACCEPTS_IMAGES=0` to use text-based observations on a text-only model.

| Tools | Purpose |
| --- | --- |
| `computer_view`, `computer_input` | Observe a screenshot and send mouse or keyboard input |
| `computer_read_window` | Read the current window or an identified application through accessibility |
| `computer_browser_read`, `computer_browser_input` | List tabs, inspect pages, open a URL, click by accessible name, or fill a labeled field |
| `computer_export_file`, `computer_stage_artifact` | Export from Downloads or Exports, or stage an authorized task file, after approval |
| `computer_request_takeover` | Pause for a human to take over the same computer |

Browser mutations require the tab ID and observed URL. Reinspect after navigation. Files transferred through the desktop have an 8 MiB limit. Staged files are read-only copies. Exported artifacts stay private until shared or published.

### Optional Computer Shell

Add the bundled [computer shell extension](../examples/computer-shell-plugin.mjs) to your profile’s `extensions` and enable the `computer_shell` tool for the Bot with `setBotTool(bot.id, "computer_shell", true)`. Extension paths are relative to the profile file. Use a Docker or dedicated desktop host with shell support. For an embedded application, register `computerShellPlugin()` from `@hyperbot/computer-shell`.

Agent Core exposes the shell through `tool_search`. Once discovered, the shell stays visible across host-tool pauses in that run. Each command starts in the same per-task directory on the Bot’s desktop volume. Use `computer_export_file` to deliver a file to the conversation. The default offline Sandbox handles independent calculations and remains available alongside the shell.

## Human takeover

1. Watch for an `action.required` event with a takeover action. Request control with `takeOverComputer(botId, { actionId, expectedAttempt })`. For a task without a takeover action, use `{ runId, expectedAttempt }`. Use the displayed run's attempt.
2. Show the frame with `computerFrame`. A delegated operator supplies the run ID and current lease token. The corresponding HTTP frame request uses `X-Hyperbot-Computer-Lease`.
3. Send input with `sendComputerInput(botId, lease.token, input)`. The five-minute input lease is exclusive and scoped to the operator, credential, computer, and task attempt. The reference apps stop accepting input when they lose the connection or current frame.
4. Call `returnComputer(botId, lease.token)`. The API clears the clipboard, resumes the same task, and acknowledges a repeat of a completed handback for a short period. A returned or superseded token cannot send input.

Owners can preview, wake, or sleep their own desktops with `botComputer`, `computerFrame`, `wakeComputer`, and `sleepComputer`. Takeover blocks agent input on this desktop. If capacity is full or the desktop is occupied, pending tool calls enter `waiting_computer` and free their execution slot until they can continue. An operation already sent to the desktop with an unknown outcome may require operator verification.
