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
  hyperbot_unavailable: "Could not reach the Hyperbot server. Check that it is running.",
  invalid_access_key: "The app access key is incorrect.",
  human_session_required: "Sign in with a human account to use this app.",
  human_action_required: "An authorized human account must handle this request.",
  unauthorized: "The server credentials are invalid. Check the app configuration.",
  sign_in_required: "Your session expired. Refresh and sign in again.",
  network_offline: "Connection lost. Retry when back online.",
  bot_not_in_group: "The Bot is no longer in the group. Choose another.",
  group_routing_unavailable: "The group could not dispatch tasks. Try again shortly.",
  handoff_policy_denied: "The current policy does not allow a handoff between these bots.",
  artifact_not_found: "This file is currently unavailable. Select another file.",
  invalid_artifact_upload: "Select a file with a valid name up to 120 characters.",
  upload_too_large: "A file can be up to 8 MB.",
  artifact_content_unavailable: "File content is temporarily unavailable.",
  artifact_preview_unavailable: "This file cannot be previewed. Download it to open it.",
  invalid_artifact_references: "Invalid file references. You can reference up to 8 files.",
  conversation_not_found: "This private conversation is currently unavailable.",
  quoted_message_not_found: "This message cannot be quoted. Select a message in the current conversation.",
  invalid_message_reference: "Invalid quote. Select the message again.",
  result_delivery_pending: "Group delivery is pending. Saved files are available and delivery can be retried.",
  delivery_destination_unavailable: "Could not deliver to the original group. Check group membership and app permissions.",
  handoff_retry_unavailable: "This handoff cannot be retried. Check group membership and existing tool results.",
  automation_retry_unavailable: "This task cannot be retried. Check execution access and the previous tool operations.",
  computer_already_leased: "Someone is already controlling this computer.",
  computer_frame_unavailable: "Could not read the computer screen.",
  computer_backend_unavailable: "The desktop service is temporarily unavailable.",
  computer_in_use: "This computer is running a task.",
  computer_backend_changed: "The desktop backend changed. This task can no longer take over the computer.",
  computer_reserved_for_run: "This computer is reserved for a task. Open it from that task.",
  computer_lease_required: "Take over to see the desktop.",
  computer_lease_invalid: "The takeover lease expired or is no longer valid.",
  computer_not_found: "This account cannot access this computer.",
  run_not_found: "This account cannot access the task.",
  run_attempt_changed: "This task has a new execution attempt. Check its current status and try again.",
  idempotency_conflict: "This request was already submitted. Refresh to see the result.",
  model_budget_exceeded: "This task reached a model usage limit.",
  steering_unavailable: "This task no longer accepts additional instructions.",
  steering_limit: "This task has reached its limit of eight additional instructions.",
  invalid_steering: "An instruction for the current task must be 2,000 characters or fewer.",
  gmail_search_in_progress: "This Gmail search is already running.",
  gmail_search_unavailable: "Could not search Gmail through Composio. Check the connected account and retry.",
  connector_auth_config_required: "Composio has no enabled authorization configuration for this app.",
  connector_link_unavailable: "Could not create an authorization link. Try again or check the Composio configuration.",
  action_unavailable: "This request expired.",
  invalid_request: "Check your input.",
  invalid_bot: "Check the name, instructions, and avatar. Use a PNG up to 40 KB and 256 × 256 pixels.",
  bot_version_conflict: "Bot The profile was updated elsewhere. Reopen Settings before editing.",
  automation_destination_unavailable: "Run Bot or its delivery target is unavailable. Check the conversation and group membership.",
  webhook_authentication_unavailable: "This deployment does not support this Webhook authentication method.",
  webhook_rotation_superseded: "A newer credential replaced this rotation. Start a new rotation if needed.",
  connector_trigger_unavailable: "Could not subscribe to app events. Check account authorization and event configuration.",
  invalid_memory: "Check memory text and tags. Each tag can contain up to 40 characters, with up to 8 items.",
  connector_trigger_change_in_progress: "This account's event subscriptions are being updated. Try again shortly.",
  connector_trigger_creation_superseded: "This subscription was updated. Refresh Automations to see its current state.",
  connector_trigger_creation_outcome_unknown: "The remote subscription outcome is unknown. Check the subscription in Composio.",
  memory_version_conflict: "This memory was updated elsewhere. Review the latest version and try again.",
};

export class ChatError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(errors[code] ?? `Request failed (${code}).`);
  }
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
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new ChatError(response.status, result.error ?? String(response.status));
  }
  return response;
}

export async function api<T = void>(path: string, body?: object, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const response = await request(path, { method, body });
  return response.status === 204 ? undefined as T : await response.json() as T;
}

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
export function notice(value: unknown) {
  const node = $("#notice");
  const dialog = [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1);
  (dialog ?? document.body).append(node);
  node.textContent = value instanceof Error ? value.message : String(value);
  node.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { node.hidden = true; }, 5_500);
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
  try { await action(); } catch (error) { notice(error); }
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
