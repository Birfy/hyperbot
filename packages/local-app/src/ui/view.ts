import type { Run, RunOutputChange, RunState } from "@hyperbot/contracts";

export const $ = <E extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<E>(selector)!;

const encoded = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const h = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => encoded[char as keyof typeof encoded]);
export const time = (value: string) => new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
export const segment = (value: string) => encodeURIComponent(value);
export const isDone = (state: RunState) => ["succeeded", "failed", "interrupted", "cancelled"].includes(state);
export const labels: Record<RunState, string> = {
  queued: "排队中", running: "运行中", waiting_user: "等待你处理", waiting_computer: "等待电脑", waiting_child: "接力中",
  succeeded: "完成", failed: "执行失败", interrupted: "任务中断", cancelled: "已取消",
};

export function applyOutputChange(run: Run, change: RunOutputChange): Run | undefined {
  const current = run.outputRevision ?? 0;
  if (change.revision <= current) return run;
  if (change.delta !== null && change.revision !== current + 1) return undefined;
  return { ...run, outputRevision: change.revision,
    outputPreview: change.delta === null ? null : (run.outputPreview ?? "") + change.delta };
}

export function mergeRunPreview(snapshot: Run, current?: Run): Run {
  if (!current || isDone(snapshot.state) || (current.outputRevision ?? 0) <= (snapshot.outputRevision ?? 0)) return snapshot;
  return { ...snapshot, outputPreview: current.outputPreview, outputRevision: current.outputRevision };
}

export function privateConversationLabel(id: string, preview?: string | null): string {
  const title = preview && (preview.length > 48 ? preview.slice(0, 48).toWellFormed() + "…" : preview);
  return `私聊 · ${title ? title + " · " : ""}${id.slice(0, 8)}`;
}

export function automationLabel(run: Pick<Run, "triggerSource" | "triggerName">): string | undefined {
  if (!run.triggerSource) return undefined;
  const label = { schedule: "定时任务", webhook: "Webhook", composio: "Composio" }[run.triggerSource];
  return run.triggerName ? `${label} · ${run.triggerName}` : label;
}

const errors: Record<string, string> = {
  hyperbot_unavailable: "暂时连不上 Hyperbot 基座，请检查基座是否运行。",
  invalid_access_key: "应用访问密钥有误。",
  human_session_required: "此应用需要使用真人账号登录。",
  human_action_required: "请由获准的真人账号处理。",
  unauthorized: "基座凭据失效，请检查插件配置。",
  sign_in_required: "登录已过期，请刷新并重新登录。",
  network_offline: "连接中断。恢复网络后可以重试。",
  bot_not_in_group: "该 Bot 已不在群聊，请重新选择。",
  group_routing_unavailable: "群聊暂时无法分派任务，请稍后重试。",
  handoff_policy_denied: "当前接力规则不允许这两个 Bot 交接。",
  artifact_not_found: "这份文件当前不可访问，请重新选择文件。",
  artifact_content_unavailable: "暂时无法读取文件内容。",
  artifact_preview_unavailable: "这份文件无法预览，可以下载后打开。",
  invalid_artifact_references: "文件引用无效，一次最多可引用 8 份文件。",
  conversation_not_found: "这条私聊当前不可访问。",
  quoted_message_not_found: "无法引用这条消息，请从当前会话重新选择。",
  invalid_message_reference: "消息引用无效，请重新选择。",
  result_delivery_pending: "群投递未完成。文件已保存，可以重试。",
  delivery_destination_unavailable: "当前无法投递到原群，请检查群成员和应用权限。",
  handoff_retry_unavailable: "当前接手任务不可重试。请检查成员权限和已有的工具结果。",
  automation_retry_unavailable: "当前任务无法重试，请核对执行权限和上一轮的工具操作。",
  computer_already_leased: "这台电脑正在被接管。",
  computer_frame_unavailable: "暂时无法读取电脑画面。",
  computer_backend_unavailable: "桌面服务暂时不可用。",
  computer_in_use: "这台电脑正在执行任务。",
  computer_backend_changed: "电脑后端已切换，原任务无法继续接管。",
  computer_reserved_for_run: "这台电脑已分配给任务。请从该任务打开电脑。",
  computer_lease_required: "接管后可查看桌面画面。",
  computer_lease_invalid: "接管权限已过期或失效。",
  computer_not_found: "当前账号没有这台电脑的访问权限。",
  run_not_found: "当前账号没有这个任务的访问权限。",
  run_attempt_changed: "任务已进入新的执行轮次。请查看当前状态后再操作。",
  idempotency_conflict: "该请求已经提交，请刷新后查看结果。",
  action_unavailable: "这个待办已经过期。",
  invalid_request: "请检查输入的内容。",
  invalid_bot: "请检查名称、指令和头像。头像须为不超过 40 KB、边长不超过 256 像素的 PNG。",
  bot_version_conflict: "Bot 资料已在别处更新。请重新打开设置后再编辑。",
  automation_destination_unavailable: "执行 Bot 或投递目标当前不可用。请检查会话和群成员。",
  webhook_authentication_unavailable: "当前部署不支持这种 Webhook 鉴权方式。",
  webhook_rotation_superseded: "这次轮换已被更新的凭据替代。可以重新发起轮换。",
  connector_trigger_unavailable: "无法订阅应用事件。请检查账号授权和事件配置。",
  invalid_memory: "请检查记忆内容和标签。每个标签最多 40 字，最多 8 个。",
  connector_trigger_change_in_progress: "该账号的事件订阅正在更新。请稍后重试。",
  connector_trigger_creation_superseded: "此订阅已有更新。请刷新自动化列表查看当前状态。",
  connector_trigger_creation_outcome_unknown: "远端订阅结果未知。请先在连接服务中核对订阅状态。",
  memory_version_conflict: "这条记忆已在别处更新。请核对最新内容后再试。",
};

export class ChatError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(errors[code] ?? `操作失败（${code}）。`);
  }
}

export async function request(path: string, { method = "GET", body, signal, headers }: {
  method?: string; body?: object; signal?: AbortSignal; headers?: Record<string, string>;
} = {}) {
  const response = await fetch(path, { method, signal, headers: body ? { ...headers, "content-type": "application/json" } : headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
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
  element.innerHTML = `<header class="sheet-heading"><h2 id="${id}">${h(title)}</h2><button type="button" class="icon-button" data-close aria-label="关闭">×</button></header>${content}`;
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
