import type { ActionRequest, Artifact, Bot, Conversation, Group, GroupChatPage, GroupDispatch, GroupEvent,
  GroupMember, GroupMessage, LocalUser, Run } from "@hyperbot/contracts";
import { desktopButton, openDesktop } from "./desktop.js";
import { automations, botSettings, connections } from "./settings.js";
import { $, api, avatar, ChatError, choiceOptions, controls, formValues, h, isDone, labels, notice, segment, submitted, time } from "./view.js";

type Overview = { user: LocalUser; features: string[]; bots: Bot[]; groups: Group[] };
type Selection = { kind: "bot" | "group"; id: string; conversationId?: string };
type Thread = Selection & {
  name: string; conversations: Conversation[]; members: GroupMember[]; mentions: Set<string>; handoff: string;
  messages: Map<string, GroupMessage>; runs: Map<string, Run>; source: Map<string, string>;
  artifacts: Map<string, Artifact[]>; before: string | null; events?: EventSource; reload?: ReturnType<typeof setTimeout>;
};

const root = $("#app");
let overview: Overview;
let thread: Thread | undefined;
let inbox: ActionRequest[] = [];
let generation = 0;
const drafts = new Map<string, { input: string; key: string }>();
const has = (feature: string) => overview.features.includes(feature);
const nameOf = (id: string) => thread?.members.find((member) => member.id === id)?.name
  ?? overview.bots.find((bot) => bot.id === id)?.name ?? "Bot";
const draftId = (current: Thread) => current.conversationId ?? current.id;

function signIn() {
  root.innerHTML = `<main class="sign-in"><section><div class="brand"><span class="mark">H</span><strong>Hyperbot</strong></div>
    <h1>登录聊天</h1><form id="sign-in"><label>访问密钥<input type="password" name="key" required autofocus autocomplete="current-password"></label>
    <button class="primary" type="submit">继续</button></form></section></main>`;
  root.setAttribute("aria-busy", "false");
  const form = $<HTMLFormElement>("#sign-in");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      await api("/api/sign-in", { key: formValues(form)("key") });
      await start();
    });
  };
}

async function start() {
  try { overview = await api<Overview>("/api/overview"); }
  catch (error) {
    if (error instanceof ChatError && error.code === "sign_in_required") return signIn();
    root.innerHTML = `<main class="sign-in"><section><div class="brand"><span class="mark">H</span><strong>Hyperbot</strong></div>
      <h1>无法打开聊天</h1><p>${h(error instanceof Error ? error.message : error)}</p><button data-cmd="reload" type="button">重试</button></section></main>`;
    root.setAttribute("aria-busy", "false");
    return;
  }
  root.innerHTML = `<div class="layout">
    <aside class="navigation" id="navigation" aria-label="工作区导航">
      <div class="brand"><span class="mark">H</span><strong>Hyperbot</strong></div>
      <div class="nav-body" id="nav-items"></div>
      <div class="profile"><div>${avatar(overview.user.name, "user")}<span>${h(overview.user.name)}</span></div>
        <button class="icon-button" type="button" aria-label="退出登录" data-cmd="sign-out">↪</button></div>
    </aside>
    <button type="button" class="nav-backdrop" data-cmd="navigation" aria-label="收起导航" tabindex="-1"></button>
    <main id="workspace" aria-label="聊天"></main>
  </div>`;
  root.setAttribute("aria-busy", "false");
  drawNav();
  const initial = selectionFromHash() ?? defaultSelection();
  if (initial) await select(initial);
  else emptyWorkspace();
  void refreshInbox();
}

function defaultSelection(): Selection | undefined {
  if (overview.bots[0]) return { kind: "bot", id: overview.bots[0].id };
  if (overview.groups[0]) return { kind: "group", id: overview.groups[0].id };
}

function selectionFromHash(): Selection | undefined {
  const match = /^#(bot|group)\/([a-zA-Z0-9-]+)(?:\/([a-zA-Z0-9-]+))?$/.exec(location.hash);
  if (!match) return undefined;
  const kind = match[1] as Selection["kind"];
  const list = kind === "bot" ? overview.bots : overview.groups;
  if (list.some(({ id }) => id === match[2])) return { kind, id: match[2], conversationId: match[3] };
}

function drawNav() {
  const collection = (items: { id: string; name: string }[], kind: Selection["kind"]) => items.map((item) => `
    <button class="nav-item" type="button" data-cmd="select" data-kind="${kind}" data-id="${h(item.id)}"
        aria-current="${thread?.id === item.id ? "page" : "false"}">${avatar(item.name, kind)}<span>${h(item.name)}</span></button>
  `).join("");
  $("#nav-items").innerHTML = `
    <button class="nav-item utility" type="button" data-cmd="inbox"><span aria-hidden="true">◉</span><span>待我处理</span>
      ${inbox.length ? `<span class="badge">${inbox.length}</span>` : ""}</button>
    ${has("direct-runs") ? `<section><div class="nav-title"><h2>Bot</h2>
      <button class="icon-button" type="button" data-cmd="new-bot" aria-label="新建 Bot">＋</button></div>${collection(overview.bots, "bot")}</section>` : ""}
    ${has("group-chat") ? `<section><div class="nav-title"><h2>群聊</h2>
      <button class="icon-button" type="button" data-cmd="new-group" aria-label="新建群聊">＋</button></div>${collection(overview.groups, "group")}</section>` : ""}
    <div class="nav-utilities">
      ${has("schedules") ? `<button class="nav-item utility" data-cmd="automations" type="button"><span aria-hidden="true">◷</span>自动化</button>` : ""}
      ${has("app-connections") ? `<button class="nav-item utility" data-cmd="connections" type="button"><span aria-hidden="true">⎋</span>已连接应用</button>` : ""}
    </div>`;
}

function emptyWorkspace() {
  $("#workspace").innerHTML = `<header class="workspace-heading"><button class="icon-button mobile-nav" data-cmd="navigation" aria-label="展开导航">☰</button><h1>聊天</h1></header>
    <div class="empty"><h2>开始一段对话</h2>${has("direct-runs") ? '<button class="primary" type="button" data-cmd="new-bot">新建 Bot</button>' : ""}</div>`;
}

async function select(selection: Selection, history: "push" | "replace" = "replace") {
  const epoch = ++generation;
  if (thread) {
    thread.events?.close();
    clearTimeout(thread.reload);
    const field = document.querySelector<HTMLTextAreaElement>("#message-text");
    if (field?.value) saveDraft(thread, field.value);
  }
  const target = (selection.kind === "bot" ? overview.bots : overview.groups).find(({ id }) => id === selection.id);
  if (!target) return emptyWorkspace();
  const current: Thread = {
    ...selection, name: target.name, conversations: [], members: [], mentions: new Set(), handoff: "", before: null,
    messages: new Map(), runs: new Map(), source: new Map(), artifacts: new Map(),
  };
  thread = current;
  root.querySelector(".layout")?.classList.remove("nav-open");
  drawNav();
  drawWorkspace(current);
  $("#chat-log").innerHTML = `<div class="empty">正在读取对话…</div>`;
  try {
    if (current.kind === "bot") {
      const path = `/api/bots/${segment(current.id)}/conversations`;
      current.conversations = await api(path);
      if (epoch !== generation) return;
      const existing = current.conversations.find(({ id }) => id === current.conversationId) ?? current.conversations[0];
      const conversation = existing ?? await api<Conversation>(path, {});
      if (epoch !== generation) return;
      if (!existing) current.conversations = [conversation];
      current.conversationId = conversation.id;
      applyHistory(current, history);
      $<HTMLTextAreaElement>("#message-text").value = draftText(current);
      await refreshPrivate(current);
      if (thread === current) subscribe(current, `/api/conversations/${segment(conversation.id)}/events`);
    } else {
      const path = `/api/groups/${segment(current.id)}`;
      const [page, members] = await Promise.all([api<GroupChatPage>(`${path}/chat`), api<GroupMember[]>(`${path}/members`)]);
      if (epoch !== generation) return;
      current.members = members;
      loadPage(current, page);
      applyHistory(current, history);
      $<HTMLTextAreaElement>("#message-text").value = draftText(current);
      drawHeader(current);
      drawMentions(current);
      drawLog(current);
      void refreshArtifacts(current, Array.from(current.runs.values()).slice(-8).map(({ id }) => id));
      subscribe(current, `${path}/events?cursor=${page.eventCursor}`);
    }
    if (thread === current) $<HTMLButtonElement>("#send-message").disabled = false;
  } catch (error) {
    if (thread === current) {
      $("#chat-log").innerHTML = `<div class="empty"><p>${h(error instanceof Error ? error.message : error)}</p>
        <button data-cmd="refresh-thread" type="button">重试</button></div>`;
    }
  }
}

function applyHistory(current: Thread, mode: "push" | "replace") {
  const next = `#${current.kind}/${current.id}${current.conversationId ? `/${current.conversationId}` : ""}`;
  if (next === location.hash) return;
  if (mode === "push") history.pushState(null, "", next);
  else history.replaceState(null, "", next);
}

function drawWorkspace(current: Thread) {
  $("#workspace").innerHTML = `<header class="workspace-heading"><div class="workspace-name">
    <button class="icon-button mobile-nav" type="button" data-cmd="navigation" aria-label="展开导航">☰</button>
    ${avatar(current.name, current.kind)}<div><h1>${h(current.name)}</h1><span id="connection-state" class="muted">连接中</span></div></div>
    <div id="workspace-controls" class="actions"></div></header>
    <div id="chat-log" class="chat-log" aria-label="聊天记录"></div>
    <footer class="composer-wrap"><form id="composer" class="composer">
      <textarea name="input" id="message-text" rows="2" required maxlength="12000" aria-label="消息" placeholder="${current.kind === "bot" ? "发送消息给 " + h(current.name) : "向群聊发送消息"}"></textarea>
      <div class="composer-actions"><div id="mention-controls"></div>
        <button class="primary" id="send-message" type="submit" disabled>发送 <span aria-hidden="true">↑</span></button>
      </div></form></footer>`;
  drawHeader(current);
  const composer = $<HTMLFormElement>("#composer");
  composer.onsubmit = (event) => { event.preventDefault(); void submitted(composer, () => send(current)); };
  const input = $<HTMLTextAreaElement>("#message-text");
  input.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey && !$<HTMLButtonElement>("#send-message").disabled) {
      event.preventDefault();
      composer.requestSubmit();
    }
    const mentions = document.querySelector<HTMLDetailsElement>("#mentions");
    if (event.key === "@" && current.kind === "group" && mentions) {
      event.preventDefault();
      mentions.open = true;
      mentions.querySelector<HTMLInputElement>("input")?.focus();
    }
  };
}

function drawHeader(current: Thread) {
  const node = $("#workspace-controls");
  if (current.kind === "group") {
    node.innerHTML = `<button type="button" data-cmd="members">成员${current.members.length ? ` · ${current.members.length}` : ""}</button>`;
    return;
  }
  node.innerHTML = `
    ${current.conversations.length > 1 ? `<select id="conversation-picker" aria-label="私聊历史">${current.conversations.map(({ id }, index) =>
      `<option value="${h(id)}" ${id === current.conversationId ? "selected" : ""}>会话 ${current.conversations.length - index}</option>`).join("")}</select>` : ""}
    <button type="button" data-cmd="new-conversation">新会话</button>
    ${has("bot-computer") ? desktopButton(current.id, current.name) : ""}
    <button type="button" data-cmd="bot-settings">设置</button>`;
  const picker = node.querySelector<HTMLSelectElement>("#conversation-picker");
  if (picker) picker.onchange = () => void select({ kind: "bot", id: current.id, conversationId: picker.value }, "push");
}

function drawMentions(current: Thread) {
  const node = $("#mention-controls");
  if (current.kind !== "group") return;
  const items = current.members.filter(({ kind }) => kind === "bot");
  if (!items.length) { node.innerHTML = ""; return; }
  const wasOpen = node.querySelector<HTMLDetailsElement>("details")?.open;
  const currentItems = items.filter(({ id }) => current.mentions.has(id));
  const canHandoff = currentItems.length === 1 && items.length > 1;
  node.innerHTML = `<details id="mentions" ${wasOpen ? "open" : ""}><summary>@ 点名${currentItems.length ? ` · ${currentItems.length}` : ""}</summary>
    <fieldset class="mention-list"><legend>要回复的 Bot</legend>${items.map((item) =>
      `<label><input type="checkbox" value="${h(item.id)}" ${current.mentions.has(item.id) ? "checked" : ""}> ${h(item.name)}</label>`).join("")}
    <button type="button" data-cmd="done-mentions">完成</button></fieldset></details>
    ${canHandoff ? `<label class="handoff-select">接手 Bot <select id="handoff"><option value="">无</option>${choiceOptions(items
      .filter(({ id }) => !current.mentions.has(id)))}</select></label>` : ""}
    ${currentItems.length ? `<span class="mention-preview">${currentItems.map(({ name }) => `@${h(name)}`).join(" ")}</span>` : ""}`;
  for (const box of node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    box.onchange = () => {
      if (box.checked && current.mentions.size >= 8) { box.checked = false; notice("一条消息最多点名 8 个 Bot。"); return; }
      if (box.checked) current.mentions.add(box.value); else current.mentions.delete(box.value);
      if (current.mentions.size !== 1 || current.mentions.has(current.handoff)) current.handoff = "";
      drawMentions(current);
      [...node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(({ value }) => value === box.value)?.focus();
    };
  }
  const handoff = node.querySelector<HTMLSelectElement>("#handoff");
  if (handoff) {
    handoff.value = current.handoff;
    handoff.onchange = () => { current.handoff = handoff.value; };
  }
}

function saveDraft(current: Thread, input: string) {
  const id = draftId(current);
  const existing = drafts.get(id);
  const signature = JSON.stringify([input, [...current.mentions].sort(), current.handoff]);
  if (existing?.input === signature) return existing.key;
  const key = crypto.randomUUID();
  drafts.set(id, { input: signature, key });
  return key;
}

function draftText(current: Thread) {
  const draft = drafts.get(draftId(current));
  if (!draft) return "";
  const [text, mentions, handoff] = JSON.parse(draft.input) as [string, string[], string];
  current.mentions = new Set(mentions);
  current.handoff = handoff;
  return text;
}

async function send(current: Thread) {
  const field = $<HTMLTextAreaElement>("#message-text");
  const input = field.value.trim();
  if (!input || current !== thread) return;
  const key = saveDraft(current, input);
  if (current.kind === "bot" && current.conversationId) {
    const run = await api<Run>(`/api/conversations/${segment(current.conversationId)}/messages`, { input, key });
    if (!current.runs.has(run.id)) current.runs.set(run.id, run);
  } else if (current.kind === "group") {
    const { message, runs } = await api<GroupDispatch>(`/api/groups/${segment(current.id)}/messages`, {
      input, key, mentionedBotIds: [...current.mentions], handoffBotId: current.handoff || undefined,
    });
    current.messages.set(message.id, message);
    for (const run of runs) {
      if (!current.runs.has(run.id)) current.runs.set(run.id, run);
      current.source.set(run.id, message.id);
    }
    current.mentions.clear();
    current.handoff = "";
  }
  drafts.delete(draftId(current));
  if (current === thread) {
    if (field.value.trim() === input) field.value = "";
    drawMentions(current);
    drawLog(current, true);
    field.focus();
  }
}

function loadPage(current: Thread, page: GroupChatPage, prepend = false) {
  if (prepend) current.messages = new Map([...page.messages.map((message) => [message.id, message] as const), ...current.messages]);
  else for (const message of page.messages) current.messages.set(message.id, message);
  for (const { sourceMessageId, run } of page.runs) {
    if (!current.runs.has(run.id)) current.runs.set(run.id, run);
    current.source.set(run.id, sourceMessageId);
  }
  current.before = page.before;
}

async function refreshPrivate(current: Thread) {
  if (!current.conversationId) return;
  const runs = await api<Run[]>(`/api/conversations/${segment(current.conversationId)}/runs`);
  if (thread !== current) return;
  const existing = current.runs;
  current.runs = new Map(runs.map((run) => [run.id, run]));
  for (const [id, run] of existing) if (!current.runs.has(id)) current.runs.set(id, run);
  drawHeader(current);
  drawLog(current);
  void refreshArtifacts(current, runs.filter(({ state }) => isDone(state) || state === "waiting_user").slice(-8).map(({ id }) => id));
}

function subscribe(current: Thread, path: string) {
  const source = new EventSource(path);
  current.events = source;
  const status = (text: string) => { if (thread === current) $("#connection-state").textContent = text; };
  source.onopen = () => status("已连接");
  source.onerror = () => status("正在重连…");
  source.addEventListener("unavailable", () => { source.close(); status("会话暂时不可用"); });
  source.onmessage = ({ data }) => {
    if (thread !== current) return;
    if (current.kind === "group") applyGroupEvent(current, JSON.parse(data) as GroupEvent);
    clearTimeout(current.reload);
    current.reload = setTimeout(() => {
      if (thread !== current) return;
      if (current.kind === "bot") void refreshPrivate(current).catch((error: unknown) => {
        if (!(error instanceof ChatError) || error.code !== "network_offline") notice(error);
      });
      else drawLog(current);
      void refreshInbox();
    }, 55);
  };
}

function applyGroupEvent(current: Thread, event: GroupEvent) {
  if (event.type === "group.message.created") current.messages.set(event.message.id, event.message);
  else if (event.type === "group.artifact.published") {
    const artifacts = current.artifacts.get(event.artifact.runId) ?? [];
    current.artifacts.set(event.artifact.runId, [...artifacts.filter(({ id }) => id !== event.artifact.id), event.artifact]);
  } else {
    const { run } = event;
    const old = current.runs.get(run.id);
    current.runs.set(run.id, {
      conversationId: null, groupId: current.id, input: current.messages.get(event.sourceMessageId)?.text ?? "",
      output: null, error: null, ...old, ...run,
    });
    current.source.set(run.id, event.sourceMessageId);
    if (isDone(run.state) || run.state === "waiting_user" || run.state === "waiting_child") {
      void refreshArtifacts(current, [run.id]);
      if (isDone(run.state) && run.state !== "succeeded") void api<Run>(`/api/runs/${segment(run.id)}`).then((detail) => {
        if (thread !== current) return;
        current.runs.set(detail.id, detail);
        drawLog(current);
      }).catch(() => {});
    }
  }
}

async function refreshArtifacts(current: Thread, ids: string[]) {
  await Promise.all(ids.map(async (id) => {
    const artifacts = await api<Artifact[]>(`/api/runs/${segment(id)}/artifacts`).catch(() => undefined);
    if (artifacts) current.artifacts.set(id, artifacts);
  }));
  if (thread === current) drawLog(current);
}

async function refreshInbox() {
  try { inbox = await api<ActionRequest[]>("/api/actions"); }
  catch { return; }
  if (!overview || !document.querySelector("#nav-items")) return;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("#nav-items button") : null;
  const cmd = focused?.dataset.cmd;
  const id = focused?.dataset.id;
  drawNav();
  if (cmd) [...document.querySelectorAll<HTMLElement>("#nav-items button")].find((button) =>
    button.dataset.cmd === cmd && button.dataset.id === id)?.focus({ preventScroll: true });
  if (thread) drawLog(thread);
}

function actionCard(action: ActionRequest) {
  const options = Array.isArray(action.parameters.options) ? action.parameters.options.filter((x): x is string => typeof x === "string") : [];
  const title = action.kind === "approval" ? "请求确认" : action.kind === "takeover" ? "需要接管电脑" : "需要你的回答";
  const details = action.toolName === "save_text_artifact"
    ? `<p class="tool-name">写入文件 · ${h(action.parameters.name)}</p><pre>${h(action.parameters.text)}</pre>`
    : `<div class="tool-name">${h(action.toolName)}</div><pre>${h(JSON.stringify(action.parameters, null, 2))}</pre>`;
  const body = action.kind === "approval" ? `${details}
    <div class="actions"><button class="primary" type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="approve">允许这一次</button>
    <button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="deny">拒绝</button></div>`
    : action.kind === "takeover" ? `<p>${h(action.parameters.reason)}</p>${desktopButton(action.botId, nameOf(action.botId), action.runId, action.id)}`
      : `<p>${h(action.parameters.question)}</p>${options.length ? `<div class="actions">${options.map((text) =>
        `<button type="button" data-cmd="resolve" data-id="${h(action.id)}" data-decision="answer" data-answer="${h(text)}">${h(text)}</button>`).join("")}</div>`
        : `<form class="inline-form answer-form" data-id="${h(action.id)}"><input name="answer" maxlength="2000" required aria-label="回答"><button type="submit">提交回答</button></form>`}`;
  return `<section class="action-card" aria-label="${title}"><h3>${title}</h3>${body}</section>`;
}

function artifactLink(artifact: Artifact, canPublish: boolean) {
  return `<div class="artifact"><a href="/api/artifacts/${segment(artifact.id)}/download" download><span aria-hidden="true">↓</span> ${h(artifact.name)}</a>
    ${artifact.published ? '<span class="muted">已共享</span>' : canPublish ? `<button type="button" data-cmd="publish" data-id="${h(artifact.id)}" data-run="${h(artifact.runId)}">共享到群聊</button>` : ""}</div>`;
}

function runCard(current: Thread, run: Run, owned: boolean) {
  const stage = run.parentRunId ? "接手" : run.childRunId ? "发起接力" : "";
  const action = inbox.filter(({ runId }) => runId === run.id);
  const artifacts = current.artifacts.get(run.id) ?? [];
  if (current.kind === "bot" && run.state === "succeeded" && !artifacts.length) return "";
  return `<section class="run-card" data-run-id="${h(run.id)}"><div class="run-header">
    <span class="run-stage">${h(current.kind === "group" ? nameOf(run.botId) : "")}${stage ? ` <span class="muted">· ${stage}</span>` : ""}</span>
    <span class="status" data-state="${h(run.state)}">${h(labels[run.state])}</span>
    <div class="actions">
      ${current.kind === "group" && has("bot-computer") && overview.bots.some(({ id }) => id === run.botId) ? desktopButton(run.botId, nameOf(run.botId), run.id) : ""}
      ${owned && !isDone(run.state) ? `<button type="button" data-cmd="cancel" data-id="${h(run.id)}">停止任务</button>` : ""}
      ${current.kind === "group" ? `<button type="button" data-cmd="artifacts" data-id="${h(run.id)}">文件</button>` : ""}
    </div></div>
    ${run.error && run.state !== "cancelled" ? `<p class="muted">${h(failure(run.error))}</p>` : ""}
    ${action.map(actionCard).join("")}
    ${artifacts.map((item) => artifactLink(item, owned && current.kind === "group")).join("")}</section>`;
}

function failure(error: string) {
  const explanations: Record<string, string> = {
    execution_failed: "执行器返回失败。可以在新消息中重新提交。",
    worker_unavailable: "执行器暂时不可用。",
    action_expired: "等待回复超时。", tool_outcome_unknown: "工具执行结果待核对。",
    continuation_unavailable: "原任务的继续状态不可用。", host_restarted: "服务重启时中断。",
  };
  return explanations[error] ?? error;
}

function drawLog(current: Thread, forceScroll = false) {
  if (thread !== current) return;
  const log = $("#chat-log");
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  const oldHeight = log.scrollHeight;
  const oldTop = log.scrollTop;
  const focused = log.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  if (focused?.matches("input")) return;
  const focusKey = focused instanceof HTMLButtonElement ? { ...focused.dataset } : undefined;
  const recent = current.kind === "bot" ? [...current.runs.values()].map((run) => `<article class="turn">
    <div class="line own"><div class="message-text">${h(run.input)}</div></div>
    <div class="line answer">${avatar(current.name)}<div class="message-content">
      ${run.output ? `<div class="byline">${h(current.name)}</div><div class="message-text">${h(run.output)}</div>` : ""}
      ${runCard(current, run, true)}
    </div></div></article>`).join("") : renderGroup(current);
  log.innerHTML = `<div class="log-inner">${current.before ? '<button class="older" type="button" data-cmd="older">加载更早的消息</button>' : ""}
    ${recent || `<div class="empty">${avatar(current.name, current.kind)}<h2>${h(current.name)}</h2>
      <p>${current.kind === "group" ? "发送消息，或点名群里的 Bot。" : "发一条消息开始对话。"}</p></div>`}</div>`;
  if (forceScroll || nearBottom || oldHeight === 0) log.scrollTop = log.scrollHeight;
  else log.scrollTop = oldTop;
  if (focusKey?.cmd) [...log.querySelectorAll<HTMLButtonElement>("button[data-cmd]")]
    .find((button) => Object.entries(focusKey).every(([key, value]) => button.dataset[key] === value))?.focus({ preventScroll: true });
}

function renderGroup(current: Thread) {
  const byMessage = new Map<string, Run[]>();
  for (const run of current.runs.values()) {
    const source = current.source.get(run.id);
    if (source) byMessage.set(source, [...(byMessage.get(source) ?? []), run]);
  }
  return [...current.messages.values()].map((message) => {
    const mine = message.authorKind === "user" && message.authorId === overview.user.id;
    const mentions = message.mentionedBotIds.map((id) => `@${h(nameOf(id))}`).join(" ");
    const runs = byMessage.get(message.id) ?? [];
    return `<article class="turn"><div class="line ${mine ? "own" : "answer"}">
      ${mine ? "" : avatar(message.authorName, message.authorKind)}
      <div class="message-content"><div class="byline"><strong>${h(message.authorName)}</strong>
        ${message.authorKind === "bot" ? "<span>Bot</span>" : ""}<time datetime="${h(message.at)}">${time(message.at)}</time></div>
        <div class="message-text">${mentions ? `<span class="mentioned">${mentions}</span>` : ""}${h(message.text)}</div>
        ${runs.map((run) => runCard(current, run, mine)).join("")}</div></div></article>`;
  }).join("");
}

function newEntry(kind: "bot" | "group") {
  const bot = kind === "bot";
  const dialog = controls(bot ? "新建 Bot" : "新建群聊", `<form class="sheet-body" id="new-entry">
    <label>名称<input name="name" required maxlength="100" autocomplete="off"></label>
    ${bot ? '<label>Bot 指令<textarea name="instructions" rows="4" required maxlength="4000" placeholder="这个 Bot 擅长什么？"></textarea></label>' : ""}
    <button type="submit" class="primary">${bot ? "创建并聊天" : "创建群聊"}</button></form>`);
  const form = $<HTMLFormElement>("#new-entry");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const get = formValues(form);
      if (bot) {
        const entry = await api<Bot>("/api/bots", { name: get("name"), instructions: get("instructions") });
        overview.bots.push(entry);
        dialog.close();
        await select({ kind, id: entry.id }, "push");
      } else {
        const entry = await api<Group>("/api/groups", { name: get("name") });
        overview.groups.push(entry);
        dialog.close();
        await select({ kind, id: entry.id }, "push");
        if (thread?.id === entry.id) showMembers(thread);
      }
    });
  };
}

function showMembers(current: Thread) {
  const ownerId = overview.groups.find(({ id }) => id === current.id)?.ownerId;
  const owner = ownerId === overview.user.id;
  const remaining = overview.bots.filter((bot) => !current.members.some(({ id }) => id === bot.id));
  const dialog = controls("群成员", `<div class="sheet-body">
    <ul class="member-list">${current.members.map((member) => `<li>${avatar(member.name, member.kind)}<div><strong>${h(member.name)}</strong>
      <small>${member.kind === "bot" ? "Bot" : member.id === ownerId ? "真人 · 群主" : "真人"}</small></div>
      ${owner && member.id !== ownerId ? `<button type="button" data-member-id="${h(member.id)}" data-kind="${member.kind}" aria-label="移除 ${h(member.name)}">移除</button>` : ""}</li>`).join("")}</ul>
    ${owner ? `<form id="add-bot" class="inline-form"><label>添加 Bot<select name="memberId" required>
        ${choiceOptions(remaining, '<option value="">选择 Bot</option>')}</select></label><button type="submit" ${remaining.length ? "" : "disabled"}>添加</button></form>
      <form id="add-human" class="inline-form"><label>真人用户 ID<input name="memberId" required maxlength="64" autocomplete="off"></label><button type="submit">添加</button></form>` : ""}
  </div>`);
  const path = `/api/groups/${segment(current.id)}/members`;
  async function updated() {
    current.members = await api(path);
    if (thread === current && dialog.open) {
      drawHeader(current);
      drawMentions(current);
      showMembers(current);
    }
  }
  for (const [selector, kind] of [["#add-bot", "bot"], ["#add-human", "user"]] as const) {
    const form = dialog.querySelector<HTMLFormElement>(selector);
    if (form) form.onsubmit = (event) => {
      event.preventDefault();
      void submitted(form, async () => { await api(path, { kind, memberId: formValues(form)("memberId") }); await updated(); });
    };
  }
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-member-id]")) button.onclick = () => {
    void api(`${path}/${segment(button.dataset.kind!)}/${segment(button.dataset.memberId!)}`, undefined, "DELETE").then(updated).catch(notice);
  };
}

async function showInbox() {
  await refreshInbox();
  controls("待我处理", `<div class="sheet-body">${inbox.length ? inbox.map((action) => `<article class="inbox-entry">
    <div><strong>${h(nameOf(action.botId))}</strong><p>${h(action.parameters.question ?? action.parameters.reason ?? action.toolName)}</p></div>
    <button type="button" data-cmd="open-action" data-id="${h(action.runId)}">打开任务</button></article>`).join("") : '<p class="muted">目前没有待处理的任务。</p>'}</div>`);
}

async function openAction(id: string) {
  const run = await api<Run>(`/api/runs/${segment(id)}`);
  if (run.groupId || run.conversationId) {
    const group = run.groupId;
    ($("#sheet") as HTMLDialogElement).close();
    await select({ kind: group ? "group" : "bot", id: group ?? run.botId, conversationId: run.conversationId ?? undefined }, "push");
    const item = [...document.querySelectorAll<HTMLElement>("[data-run-id]")].find(({ dataset }) => dataset.runId === id);
    if (item) { item.scrollIntoView({ block: "center" }); return; }
  }
  const artifacts = await api<Artifact[]>(`/api/runs/${segment(id)}/artifacts`);
  controls(nameOf(run.botId), `<div class="sheet-body"><p>${h(run.input)}</p><span class="status">${h(labels[run.state])}</span>
    ${inbox.filter(({ runId }) => runId === run.id).map(actionCard).join("")}
    ${artifacts.map((item) => artifactLink(item, false)).join("")}</div>`);
}

async function resolveAction(id: string, decision: string, text?: string) {
  const action = inbox.find((item) => item.id === id);
  await api(`/api/actions/${segment(id)}`, { decision, text });
  await refreshInbox();
  if (thread?.kind === "bot") await refreshPrivate(thread);
  if (action && ($("#sheet") as HTMLDialogElement).open && $("#sheet").querySelector(".action-card")) {
    await openAction(action.runId);
  }
}

async function perform(button: HTMLButtonElement) {
  const { cmd, id = "" } = button.dataset;
  const current = thread;
  switch (cmd) {
    case "reload": return start();
    case "navigation": return root.querySelector(".layout")?.classList.toggle("nav-open");
    case "sign-out":
      await api("/api/sign-out", {});
      current?.events?.close();
      thread = undefined;
      inbox = [];
      drafts.clear();
      return signIn();
    case "select": return select({ kind: button.dataset.kind === "group" ? "group" : "bot", id }, "push");
    case "refresh-thread": if (current) return select(current); break;
    case "new-bot": return newEntry("bot");
    case "new-group": return newEntry("group");
    case "inbox": return showInbox();
    case "open-action": return openAction(id);
    case "members":
      if (current) {
        current.members = await api(`/api/groups/${segment(current.id)}/members`);
        if (thread === current) { drawHeader(current); drawMentions(current); showMembers(current); }
      }
      break;
    case "bot-settings": if (current) return botSettings(current.id, current.name); break;
    case "automations": return automations(overview.bots, overview.groups);
    case "connections": return connections(overview.bots, overview.groups);
    case "done-mentions":
      $<HTMLDetailsElement>("#mentions").open = false;
      $("#message-text").focus();
      break;
    case "new-conversation":
      if (current) {
        const conversation = await api<Conversation>(`/api/bots/${segment(current.id)}/conversations`, {});
        return select({ kind: "bot", id: current.id, conversationId: conversation.id }, "push");
      }
      break;
    case "desktop": return openDesktop({
      botId: id, name: button.dataset.name ?? nameOf(id), runId: button.dataset.run || undefined, actionId: button.dataset.action || undefined,
    }, () => void refreshInbox());
    case "resolve": return resolveAction(id, button.dataset.decision ?? "", button.dataset.answer);
    case "cancel": {
      const run = await api<Run>(`/api/runs/${segment(id)}/cancel`, {});
      if (current) { current.runs.set(run.id, run); drawLog(current); }
      await refreshInbox();
      break;
    }
    case "publish":
      await api(`/api/artifacts/${segment(id)}/publish`, {});
      if (current && button.dataset.run) await refreshArtifacts(current, [button.dataset.run]);
      break;
    case "artifacts":
      if (current) {
        await refreshArtifacts(current, [id]);
        const items = current.artifacts.get(id) ?? [];
        if (!items.length) notice("这个任务还没有文件。");
      }
      break;
    case "older":
      if (current?.before) {
        const page = await api<GroupChatPage>(`/api/groups/${segment(current.id)}/chat?before=${segment(current.before)}`);
        if (thread !== current) return;
        const log = $("#chat-log");
        const oldHeight = log.scrollHeight;
        const oldTop = log.scrollTop;
        loadPage(current, page, true);
        drawLog(current);
        log.scrollTop = oldTop + log.scrollHeight - oldHeight;
      }
      break;
  }
}

document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-cmd]") : null;
  if (!button || button.disabled) return;
  button.disabled = true;
  void perform(button).catch(notice).finally(() => { button.disabled = false; });
});
document.addEventListener("submit", (event) => {
  if (!(event.target instanceof HTMLFormElement) || !event.target.matches(".answer-form")) return;
  event.preventDefault();
  const form = event.target;
  const text = formValues(form)("answer");
  if (text) void submitted(form, async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    await resolveAction(form.dataset.id!, "answer", text);
  });
});
window.addEventListener("popstate", () => {
  if (!overview || !document.querySelector("#workspace")) return;
  const next = selectionFromHash() ?? defaultSelection();
  if (next) void select(next);
});
void start();
