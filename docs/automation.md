# Automation and integrations

Schedules, webhook deliveries, and Composio events all enter the regular run queue. Configure the executing bot, instruction, and destination on the rule. Use `automationDestinations(botId)` to list eligible private conversations and groups.

Leave the destination unset to keep results in the task. Set `conversationId` to deliver to a private chat owned by the same user and bot. Set `groupId` to deliver in a group and optionally add a `handoffBotId` from that group. The server validates the destination on submission and again before execution and delivery. Event payload fields are data. The rule determines the instruction, bot, and destination.

## Schedules

```ts
const schedule = await client.createSchedule({
  name: "Weekday briefing",
  botId: scout.id,
  groupId: group.id,
  handoffBotId: writer.id,
  instruction: "Prepare the daily release briefing.",
  startAtLocal: "2030-01-07T09:00",
  timeZone: "Asia/Shanghai",
  cadence: "weekdays",
}, randomUUID());

await client.runScheduleNow(schedule.id, randomUUID());
```

Choose `once`, `daily`, `weekdays`, or `weekly`. The local start time uses an IANA time zone. For a repeated hour during daylight saving transitions, Hyperbot uses the earlier instant. For a skipped time, it advances to the next valid local time. The API returns `nextRunAt` in UTC.

Use `setScheduleEnabled` to pause or resume and `scheduleHistory` for recent occurrences. The scheduler skips missed occurrences during downtime and avoids overlapping runs for the same schedule. An idempotency key on creation or **Run now** recovers the original rule or occurrence if a response is lost.

### Follow-ups from a conversation

Add `conversationSchedulesPlugin` to a profile with schedules and local tools enabled. Grant it to the Bots allowed to propose follow-ups.

```js
import { conversationSchedulesPlugin } from "@hyperbot/automation";

export default {
  apiVersion: 1, id: "chat-follow-ups", version: "1",
  plugins: [conversationSchedulesPlugin({ botIds: ["your-bot-id"] })],
};
```

Ask an enabled Bot to follow up once or on a recurring schedule. The approval card shows the instruction, local time, time zone, and cadence. After approval, the Bot's schedule and the tool receipt are saved in the same transaction. The schedule uses the current Bot and conversation or group. Manage it alongside other schedules. If a one-time follow-up comes due during downtime, the scheduler runs it once after restart. Application permissions and destination membership are checked again before the run and delivery. [OpenMausBot routine schedules and check-backs](https://github.com/milind-soni/OpenMausBot/blob/main/docs/routine-schedules.md#check-back-later)

The tool is available in interactive conversations initiated by the Bot owner. Scheduled runs, webhook runs, and delegated runs cannot use it to start another schedule. Extensions can replace the `automationServices.conversationSchedules` provider to supply their own durable schedule registration.

## Webhooks

```ts
const hook = await client.createWebhook({
  name: "Release notifications",
  botId: scout.id,
  instruction: "Summarize the release event.",
  payloadFields: ["reference", "status"],
  authentication: "hmac-sha256",
}, randomUUID());
```

Deliver an `application/json` body to `POST /v1/hooks/:id` with `X-Hyperbot-Event-Id`. Expose the receiver through HTTPS with your reverse proxy. Keep API management routes on the trusted side of the proxy.

| Mode | Request authentication |
| --- | --- |
| `hmac-sha256` | `X-Hyperbot-Timestamp` in Unix seconds, within five minutes of server time. `X-Hyperbot-Signature` is `v1=` followed by the lowercase hex HMAC-SHA256 of the timestamp, a newline, the event ID, a newline, and the exact body bytes, using the issued secret as the key. |
| `bearer` | `Authorization: Bearer <secret>`. Available when capabilities include `webhook-bearer`. |

A new event returns `202` and a run ID. An authenticated replay of the same event ID and bytes returns `200` with that run. Different bytes under the same event ID return `409`. Use `webhookHistory` to inspect accepted events. Rotate the secret with `rotateWebhookSecret` or stop ingress with `disableWebhook`. The secret is issued only on creation or rotation. If a creation receipt is lost, replay the original creation key to recover the rule, then rotate its secret.

Use `rotateWebhookSecret(id, { idempotencyKey, replacement })` for retryable rotation when capabilities include `webhook-rotation-idempotency`. Generate 32 random bytes and encode them as 64 lowercase hex characters. Reuse the key and replacement until the rotation is confirmed. For HTTP, send the key in `Idempotency-Key` and the replacement in the JSON body. A later rotation supersedes an earlier receipt and returns `409` if it is replayed. Rotation receipts and bearer credentials are stored as digests.

## Composio

Set `HYPERBOT_COMPOSIO_API_KEY` and `HYPERBOT_PUBLIC_URL` on the API process. Add a toolkit policy to pin allowed tools or configure event subscriptions. Expose `/v1/connections/callback` for account linking. To receive events, register `/v1/hooks/composio` in Composio and set `HYPERBOT_COMPOSIO_WEBHOOK_SECRET`. Use the authorization config ID from your Composio project.

```sh
export HYPERBOT_PUBLIC_URL='https://hyperbot.example.com'
export HYPERBOT_COMPOSIO_TOOLKITS='{"github":{"authConfigId":"ac_example","tools":{"GITHUB_GET_A_REPOSITORY":"read","GITHUB_CREATE_AN_ISSUE":"write"},"triggers":["GITHUB_COMMIT_EVENT"]}}'
```

1. Call `connectToolkit("github")` or use **Connected apps** in Chat. Open the authorization URL and use `connectionLinkStatus` to confirm the link belongs to the current session.
2. Call `grantConnection` for the bot and tool. For a repository, bind `owner` and `repo` in `fixedArguments`. A private grant is scoped to its owner. A group grant requires the group owner's selection and remains subject to each caller's access.
3. Call `createConnectorTrigger` with the connected account, event type, trigger configuration, and allowed payload fields. Use a stable creation key to recover a lost response. For an unknown outcome under a custom transport, confirm the remote subscription before retrying.
4. Use `listConnections`, `listConnectorTriggers`, and `connectorTriggerHistory` for status. To finish a failed remote revocation, repeat `revokeConnection` or `disableConnectorTrigger` with the original local ID. Revocation or disable takes effect locally immediately.

The receiver validates the original signed body and binding before enqueuing work. Delivery retries reuse an accepted run ID. Tool writes still require approval from an authorized operator.

If a provider trigger is reused for a new rule destination, Hyperbot records when the new binding takes effect. Events created before that binding can recover an existing receipt, but cannot start a new run at the new destination. Hyperbot uses the creation timestamp in the verified Composio payload for this check. [Composio event payloads](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events)

## Retry and delivery

Operator retries reuse the run ID and keep the original event or schedule context. Use `retryAutomation(runId, key, expectedAttempt)` for eligible runs. If output already exists, retry its delivery. If external writes or computer inputs have already been sent and their outcome is uncertain, inspect the external state first. The runtime surfaces these cases without replaying the operation.

The history APIs can return the latest status with `{ includeLatest: true }`. A run can be successful with its group reply still pending. Use `listResultDeliveries` and `retryResultDelivery`, or open the corresponding task in Chat or the Workbench.

## Application profile acceptance

- Group scenarios verify the selected Bot's reply identity and its visible context. A handoff limits the second Bot to the selected artifacts. After an interrupted publication, replay delivers one reply and one attachment to the initiating group. [Group routing](../apps/chat/test/advanced-product-group.e2e.mjs) · [Handoff and recovery](../tests/handoff.test.mjs)
- The conversational follow-up test approves a weekly schedule in `Asia/Shanghai` and advances the scheduler through two automatic occurrences. Each result appears in the proposing group with the same Bot identity. Removing and re-adding the Bot leaves a pending proposal closed. [Conversational schedules](../tests/conversation-schedules.test.mjs)
- Signed Webhook and simulated Composio requests reject invalid signatures. Concurrent retries of a valid delivery return the same run ID. Revoking a connection or grant stops affected queued work and prevents paused tools from executing. [Webhooks](../tests/webhooks.test.mjs) · [Composio](../tests/composio.test.mjs)
