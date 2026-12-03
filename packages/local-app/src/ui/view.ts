import type { Run, RunOutputChange, RunState } from "@hyperbot/contracts";

export const $ = <E extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<E>(selector)!;

const encoded = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const h = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => encoded[char as keyof typeof encoded]);
export const time = (value: string) => new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
export const segment = (value: string) => encodeURIComponent(value);
export const isDone = (state: RunState) => ["succeeded", "failed", "interrupted", "cancelled"].includes(state);
export const labels: Record<RunState, string> = {
  queued: "Queued", running: "Running", waiting_user: "Needs your attention", waiting_computer: "Waiting for computer", waiting_child: "Handing off",
  succeeded: "Done", failed: "Execution failed", interrupted: "Interrupted", cancelled: "Cancelled",
};

export function applyOutputChange(run: Run, change: RunOutputChange): Run | undefined {
  const current = run.outputRevision ?? 0;
  if (change.revision <= current) return run;
  if (change.delta !== null && !change.replace && change.revision !== current + 1) return undefined;
  return { ...run, outputRevision: change.revision,
    outputPreview: change.delta === null || change.replace ? change.delta : (run.outputPreview ?? "") + change.delta };
}

export function mergeRunPreview(snapshot: Run, current?: Run): Run {
  if (!current || isDone(snapshot.state) || (current.outputRevision ?? 0) <= (snapshot.outputRevision ?? 0)) return snapshot;
  return { ...snapshot, outputPreview: current.outputPreview, outputRevision: current.outputRevision };
}

export function privateConversationLabel(id: string, preview?: string | null): string {
  const title = preview && (preview.length > 48 ? preview.slice(0, 48).toWellFormed() + "…" : preview);
  return `Private chat · ${title ? title + " · " : ""}${id.slice(0, 8)}`;
}

export function automationLabel(run: Pick<Run, "triggerSource" | "triggerName">): string | undefined {
  if (!run.triggerSource) return undefined;
  const label = { schedule: "Schedules", webhook: "Webhook", composio: "Composio" }[run.triggerSource];
  return run.triggerName ? `${label} · ${run.triggerName}` : label;
}

const errors: Record<string, string> = {
  // Connection, sign-in and request validation.
  hyperbot_unavailable: "Could not reach the Hyperbot server. Check that it is running.",
  server_shutting_down: "Hyperbot is restarting or shutting down. Reconnect once it is running.",
  network_offline: "Connection lost. Retry when back online.",
  invalid_response: "Hyperbot returned an unreadable response. Refresh to check whether your last action took effect.",
  internal_error: "Hyperbot could not complete the request. Refresh to check whether your last action took effect.",
  invalid_access_key: "The app access key is incorrect. Check your key and try again.",
  human_session_required: "Sign in with a human account to use this app.",
  human_action_required: "An authorized human account must handle this request.",
  human_required: "Sign in with a human account to make this change.",
  unauthorized: "The server credentials are invalid. Check the app configuration.",
  sign_in_required: "Your session expired. Refresh and sign in again.",
  local_address_required: "Open the app from the local address it was started on.",
  same_origin_required: "Open the app directly at its configured address.",
  origin_not_allowed: "This app address is not authorized. Ask an administrator to check the app’s allowed origins.",
  scope_required: "This app lacks permission for this action. Ask an administrator to check its access.",
  scope_revoked: "Access for this app was revoked. Ask an administrator to review its permissions.",
  app_scope_required: "Use an authorized app account for this action.",
  owner_required: "Only the owner can make this change.",
  capability_unavailable: "This feature is disabled or unavailable in this deployment. Ask an administrator to check the profile.",
  invalid_request: "Check your input and try again.",
  invalid_json: "The request contains invalid JSON. Check the request format.",
  request_too_large: "The request is too large. Reduce its size and try again.",
  unsupported_media_type: "This request uses an unsupported content type. Check the request requirements.",
  route_not_found: "This action is unavailable at the current app address. Refresh and try again.",
  invalid_idempotency_key: "The submission key is invalid. Refresh and open the form again.",
  invalid_run_or_idempotency_key: "The task submission is invalid. Check the request and its submission key.",
  idempotency_conflict: "This submission key was already used. Refresh to check the result before submitting again.",
  invalid_message_key: "The message submission key is invalid. Refresh the conversation and check whether it was sent.",
  invalid_message_or_idempotency_key: "Check the message and its submission key before trying again.",
  invalid_message_format: "Enter a message or attach a supported file.",
  invalid_cursor: "The page position is invalid. Refresh to load the latest data.",
  invalid_event_cursor: "The live updates cursor is invalid. Refresh to load the latest state.",
  invalid_event_filter: "The live updates filter is invalid. Refresh to load the latest state.",
  invalid_message_cursor: "The message page is invalid. Refresh the conversation.",
  invalid_run_cursor: "The task page is invalid. Refresh the task list.",
  invalid_run_query: "The task filters are invalid. Check the filters and try again.",
  invalid_usage_query: "The usage query is invalid. Check the selected task attempt.",

  // Bots, conversations, groups and memory.
  bot_not_found: "This Bot is unavailable to your account. Refresh the Bot list or check access.",
  bot_avatar_not_found: "This Bot’s avatar is unavailable. Try refreshing the Bot list.",
  bot_not_in_group: "The Bot is no longer in the group. Choose another.",
  invalid_bot: "Check the name, instructions, and avatar. Use a PNG up to 40 KB and 256 × 256 pixels.",
  invalid_bot_model: "That model is unavailable for this Bot. Choose a model from the current list.",
  model_catalog_unavailable: "Could not load the model list. Check the Worker and try again.",
  invalid_bot_tools: "The Bot’s tools are invalid. Refresh the tool list and select available tools.",
  tool_not_found: "This tool is unavailable. Refresh the tool list.",
  invalid_tool_state: "The tool’s requested state is invalid. Reopen its settings.",
  bot_version_conflict: "The Bot profile was updated elsewhere. Reopen Settings before editing.",
  invalid_avatar_image: "Choose a PNG, JPEG, or WebP image up to 8 MB.",
  unreadable_avatar_image: "This image could not be read. Choose another avatar.",
  conversation_not_found: "This private conversation is unavailable. Reopen it from the conversation list.",
  invalid_conversation_id: "Select a valid conversation and try again.",
  group_not_found: "This group is unavailable to your account. Check your membership.",
  invalid_group: "Enter a valid group name.",
  invalid_member_kind: "Select a user or Bot as the member.",
  member_not_found: "This member is unavailable. Refresh the member list.",
  cannot_remove_group_owner: "The group owner cannot be removed.",
  invalid_mentions: "Choose up to eight Bots from this group.",
  group_routing_unavailable: "The group could not dispatch tasks. Refresh and check group membership.",
  invalid_handoff: "Choose a different Bot in the same group as the handoff recipient.",
  handoff_policy_denied: "The current policy does not allow a handoff between these Bots. Choose a permitted recipient.",
  handoff_retry_unavailable: "This handoff cannot be retried. Check group membership and existing tool results.",
  quoted_message_not_found: "This message cannot be quoted. Select a message in the current conversation.",
  invalid_message_reference: "The quote is invalid. Select the message again.",
  invalid_memory: "Check memory text and tags. Each tag can contain up to 40 characters, with up to 8 items.",
  memory_not_found: "This memory is unavailable. Refresh the memory list.",
  memory_version_conflict: "This memory was updated elsewhere. Review the latest version and try again.",
  invalid_memory_capture_setting: "The automatic memory setting is invalid. Reopen Bot Settings.",

  // Tasks, approvals and files.
  run_not_found: "This account cannot access the task. Reopen it from the task list or check access.",
  run_context_not_found: "Context is unavailable for this attempt. Review the task’s execution history.",
  run_attempt_changed: "This task has a new execution attempt. Check its current status and try again.",
  invalid_run_attempt: "Reload the task and select its current attempt.",
  steering_unavailable: "This task no longer accepts additional instructions. Send a new message if needed.",
  steering_limit: "This task has reached its limit of eight additional instructions.",
  invalid_steering: "Enter an instruction for the current task of up to 2,000 characters.",
  action_not_found: "This request is no longer available to your account. Refresh the inbox.",
  action_already_closed: "This request was already answered. Refresh the task to see what happened.",
  action_unavailable: "This request expired or is no longer available. Refresh the task.",
  invalid_action_response: "Use one of the available actions or enter a valid answer.",
  artifact_not_found: "This file is currently unavailable. Select another file.",
  invalid_artifact_upload: "Select a file with a valid name up to 120 characters.",
  upload_too_large: "A file can be up to 8 MB.",
  artifact_content_unavailable: "File content is unavailable. Refresh the task or upload the file again if you have a copy.",
  artifact_preview_unavailable: "This file cannot be previewed. Download it to open it.",
  invalid_artifact_references: "Check that the attached files are accessible. You can reference up to 8 files.",
  artifact_has_no_group: "This file has no group destination. Open the group conversation to share it there.",
  result_delivery_pending: "Group delivery is pending. Saved files are available and delivery can be retried.",
  delivery_not_found: "This delivery is unavailable. Refresh the task to see its current delivery status.",
  delivery_destination_unavailable: "Could not deliver to the original group. Check group membership and app permissions.",

  // Desktop.
  computer_already_leased: "Someone is already controlling this computer. Try again after they return control.",
  computer_frame_unavailable: "Could not read the computer screen. Refresh the desktop view.",
  computer_backend_unavailable: "The desktop service is temporarily unavailable. Check that the desktop host is running.",
  computer_in_use: "This computer is running a task. Open it from the active task or wait for it to finish.",
  computer_backend_changed: "The desktop backend changed. Review saved files, then continue in a new task.",
  computer_reserved_for_run: "This computer is reserved for a task. Open it from that task.",
  computer_lease_required: "Take over to see the desktop.",
  computer_lease_invalid: "The takeover lease expired or is no longer valid. Reopen the desktop to take over again.",
  computer_not_found: "This account cannot access this computer. Check the Bot and your access.",
  computer_capacity_reached: "All desktop slots are busy. Try again when one is available.",
  computer_not_ready: "The desktop is still starting or unavailable. Refresh its status.",
  computer_handback_required: "Return control of the computer to the Bot before continuing the task.",
  computer_taken_over: "Someone has taken over this computer. Wait for them to return control.",
  computer_input_cancelled: "Desktop input was cancelled. Check who has control before trying again.",
  invalid_computer_input: "The desktop did not accept this input. Check the input and try again.",
  invalid_takeover_target: "The selected desktop action is invalid. Reopen the active task.",

  // Connectors and automations.
  gmail_search_in_progress: "This Gmail search is already running.",
  gmail_search_unavailable: "Could not search Gmail through Composio. Check the connected account and retry.",
  connection_not_found: "This connected account is unavailable. Refresh Connections and check its authorization.",
  connection_grant_not_found: "This access grant is unavailable. Refresh Connections.",
  connection_grant_conflict: "This access grant changed or already exists. Review the current grants before editing.",
  connection_grant_unavailable: "This grant cannot be created. Check the Bot, tool, group, and account authorization.",
  connection_revoked_locally: "Local access was revoked. Check Composio to confirm the remote account was disconnected.",
  connector_account_not_active: "This connected account is inactive. Reauthorize it before trying again.",
  connector_account_unavailable: "Composio could not verify this account. Check the connection and try again.",
  connector_auth_config_required: "Composio has no enabled authorization configuration for this app. Ask an administrator to enable one.",
  connector_catalog_unavailable: "Could not load connected apps. Check the Composio configuration and try again.",
  connector_link_unavailable: "Could not create an authorization link. Try again or check the Composio configuration.",
  connector_schema_unavailable: "Could not load this tool’s configuration. Check the connection and try again.",
  connector_tool_or_arguments_not_allowed: "This tool or its arguments are outside the current grant. Review the allowed tool and arguments.",
  connector_toolkit_not_found: "This connected app is unavailable. Refresh the app list.",
  invalid_connection_callback: "This authorization link is invalid or expired. Start a new connection.",
  invalid_connection_grant: "Check the selected Bot, tool, and grant settings.",
  invalid_fixed_arguments: "Fixed arguments must be a JSON object with string values.",
  automation_destination_unavailable: "The Bot or its delivery target is unavailable. Check the conversation and group membership.",
  automation_retry_unavailable: "This task cannot be retried. Check execution access and the previous tool operations.",
  invalid_automation_source: "Select a supported automation trigger.",
  invalid_schedule: "Check the schedule name, instructions, date, and time zone.",
  invalid_schedule_state: "The requested schedule state is invalid. Refresh Automations.",
  schedule_must_be_in_future: "Choose a scheduled time in the future.",
  schedule_not_found: "This schedule is unavailable. Refresh Automations.",
  invalid_webhook_rule: "Check the Webhook name, instructions, authentication and destination.",
  invalid_webhook_rotation: "The rotation request is invalid. Reopen the Webhook before rotating its credential.",
  webhook_authentication_unavailable: "This deployment does not support this Webhook authentication method. Select an available method.",
  webhook_not_found: "This Webhook is unavailable. Refresh Automations.",
  webhook_rotation_superseded: "A newer credential replaced this rotation. Start a new rotation if needed.",
  invalid_connector_trigger: "Check the connected account, event configuration and destination.",
  invalid_trigger_config: "Event configuration must be a JSON object.",
  connector_trigger_unavailable: "Could not subscribe to app events. Check account authorization and event configuration.",
  connector_trigger_not_allowed: "This event is unavailable for the selected account. Choose an allowed event.",
  connector_trigger_not_found: "This subscription is unavailable. Refresh Automations.",
  connector_trigger_conflict: "This event subscription already exists or changed. Review the current subscriptions.",
  connector_trigger_disabled_locally: "The subscription is disabled locally. Check Composio to confirm remote cleanup.",
  connector_trigger_change_in_progress: "This account's event subscriptions are being updated. Try again shortly.",
  connector_trigger_creation_superseded: "This subscription was updated. Refresh Automations to see its current state.",
  connector_trigger_creation_outcome_unknown: "The remote subscription outcome is unknown. Check the subscription in Composio.",
};

const requestMessages: Record<number, string> = {
  400: "The request is invalid. Check your input and try again.",
  401: "Sign-in failed or expired. Refresh and check your access.",
  403: "Your account cannot perform this action. Check its permissions.",
  404: "The requested item is unavailable. Refresh the list or check your access.",
  408: "The request timed out. Refresh to check whether your last action took effect.",
  409: "The item changed or this action was already submitted. Refresh to check its current state.",
  413: errors.request_too_large,
  415: errors.unsupported_media_type,
  429: "Too many requests. Wait a moment and try again.",
};
const unexpectedError = "Could not complete the action. Refresh and check its current state before trying again.";

export class ChatError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super((Object.hasOwn(errors, code) ? errors[code] : undefined)
      ?? requestMessages[status] ?? (status >= 500 ? errors.internal_error : unexpectedError));
  }
}

// Only messages composed by the application are suitable for display as-is.
export class UserInputError extends Error {}

export function errorMessage(error: unknown): string {
  return error instanceof ChatError || error instanceof UserInputError ? error.message : unexpectedError;
}

export async function readJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
  const result: unknown = await response.json().catch(() => undefined);
  signal?.throwIfAborted();
  if (!result || typeof result !== "object") throw new ChatError(502, "invalid_response");
  return result as T;
}

export async function request(path: string, { method = "GET", body, signal, headers }: {
  method?: string; body?: object; signal?: AbortSignal; headers?: Record<string, string>;
} = {}) {
  const data = body instanceof Blob ? body : body ? JSON.stringify(body) : undefined;
  const contentType = body instanceof Blob ? "application/octet-stream" : "application/json";
  const response = await fetch(path, { method, signal, headers: body ? { ...headers, "content-type": contentType } : headers,
    body: data,
  }).catch((error: unknown) => {
    if (error instanceof TypeError) throw new ChatError(0, "network_offline");
    throw error;
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null) as { error?: unknown } | null;
    signal?.throwIfAborted();
    const code = typeof result?.error === "string" ? result.error : "request_failed";
    throw new ChatError(response.status, code);
  }
  return response;
}

export async function api<T = void>(path: string, body?: object, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await request(path, { method, body });
  return response.status === 204 ? undefined as T : await readJson<T>(response);
}

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
export function notice(message: string) {
  const node = $("#notice");
  const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
  (dialog ?? document.body).append(node);
  node.textContent = message;
  node.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { node.hidden = true; }, 5_500);
}

export function noticeError(error: unknown) {
  notice(errorMessage(error));
}

export function avatar(name: string, kind: "bot" | "user" | "group" = "bot", source?: string) {
  const colors = ["plum", "mint", "amber", "sky", "rose"];
  const index = Array.from(name).reduce((sum, char) => sum + char.codePointAt(0)!, 0) % colors.length;
  const glyph = kind === "group" ? "#" : Array.from(name.trim())[0]?.toUpperCase() ?? "?";
  return `<span class="avatar ${colors[index]} ${kind}" aria-hidden="true">${source ? `<img src="${h(source)}" alt="">` : h(glyph)}</span>`;
}

export function controls(title: string, content: string, element = $("#sheet", document) as HTMLDialogElement) {
  if (element.contains($("#notice"))) document.body.append($("#notice"));
  const id = `${element.id}-title`;
  element.innerHTML = `<header class="sheet-heading"><h2 id="${id}">${h(title)}</h2><button type="button" class="icon-button" data-close aria-label="Close">×</button></header>${content}`;
  element.querySelector("[data-close]")?.addEventListener("click", () => element.close());
  if (!element.open) element.showModal();
  return element;
}

export function formValues(form: HTMLFormElement) {
  const data = new FormData(form);
  return (name: string) => String(data.get(name) ?? "").trim();
}

type PendingSubmission = { fingerprint: string; key: string; conversationId?: string };

export class PendingSubmissions {
  private entries = new Map<string, Omit<PendingSubmission, "fingerprint">>();

  constructor(private storageKey: string) {
    try {
      const entries = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]") as [string, PendingSubmission | string][];
      for (const [fingerprint, stored] of entries) {
        const entry = typeof stored === "string" ? { key: stored } : stored;
        if (/^[a-f0-9]{64}$/.test(fingerprint) && /^[a-f0-9-]{36}$/.test(entry?.key)) this.entries.set(fingerprint, entry);
      }
    } catch { /* Retry keys still work in memory when session storage is unavailable. */ }
  }

  async prepare(fields: readonly unknown[]): Promise<PendingSubmission> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(fields)));
    const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const existing = this.entries.get(fingerprint);
    if (existing) return { ...existing, fingerprint };
    const submission = { fingerprint, key: crypto.randomUUID() };
    this.save(submission);
    return submission;
  }

  save({ fingerprint, ...entry }: PendingSubmission): void {
    this.entries.set(fingerprint, entry);
    this.persist();
  }

  complete({ fingerprint, key }: PendingSubmission): void {
    if (this.entries.get(fingerprint)?.key !== key) return;
    this.entries.delete(fingerprint);
    this.persist();
  }

  clear(): void {
    this.entries.clear();
    this.persist();
  }

  private persist(): void {
    try {
      if (this.entries.size) sessionStorage.setItem(this.storageKey, JSON.stringify([...this.entries]));
      else sessionStorage.removeItem(this.storageKey);
    } catch { /* Retry keys still work in memory when session storage is unavailable. */ }
  }
}

export async function submitted(form: HTMLFormElement, action: () => Promise<unknown>) {
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submit?.disabled) return;
  if (submit) submit.disabled = true;
  try { await action(); } catch (error) { noticeError(error); }
  finally { if (submit) submit.disabled = false; }
}

export function choiceOptions(items: { id: string; name: string }[], initial = "") {
  return initial + items.map(({ id, name }) => `<option value="${h(id)}">${h(name)}</option>`).join("");
}

export type EventFeed = { close(): void };
type FeedStatus = "connected" | "reconnecting" | "offline" | "unavailable";

export function observeEvents<T extends { id: number }>(path: string, after: number,
  receive: (event: T) => void, status: (state: FeedStatus, reconnected?: boolean) => void): EventFeed {
  let open = true;
  let connectedBefore = false;
  let cursor = after;
  let current: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failedOpens = 0;

  function connect() {
    clearTimeout(retry);
    if (!open || !navigator.onLine) return;
    current?.close();
    const url = new URL(path, window.location.origin);
    url.searchParams.set("cursor", String(cursor));
    const source = new EventSource(url);
    current = source;
    source.onopen = () => {
      if (current !== source) return;
      // A consumer's HTTP refresh may have failed after it received an event.
      const reconnected = connectedBefore || failedOpens > 0;
      connectedBefore = true;
      failedOpens = 0;
      status("connected", reconnected);
    };
    source.onerror = () => {
      if (current !== source) return;
      status("reconnecting");
      // EventSource only retries on its own while CONNECTING. An HTTP gateway error can close it.
      if (current === source && source.readyState === EventSource.CLOSED) {
        retry = setTimeout(connect, 500 * 2 ** Math.min(failedOpens++, 4));
      }
    };
    source.addEventListener("unavailable", () => { if (current === source) { close(); status("unavailable"); } });
    source.onmessage = ({ data }) => {
      if (current !== source) return;
      const event = JSON.parse(data) as T;
      if (event.id <= cursor) return;
      cursor = event.id;
      receive(event);
    };
  }

  function offline() {
    clearTimeout(retry);
    current?.close();
    current = undefined;
    status("offline");
  }

  function close() {
    open = false;
    clearTimeout(retry);
    current?.close();
    current = undefined;
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", connect);
  }

  window.addEventListener("offline", offline);
  window.addEventListener("online", connect);
  if (navigator.onLine) connect(); else offline();
  return { close };
}
