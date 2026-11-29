import type { ActionInboxEvent, ActionInboxSnapshot, ActionRequest, Artifact, Bot, Conversation, LocalUser, ResultDelivery, Run, RunEvent, RunPage, RunState,
  RunSummary } from "@hyperbot/contracts";
import { actionCard, artifactLink, failure, failureStageName, openArtifactPreview } from "@hyperbot/local-app/actions";
import { desktopButton, openDesktop } from "@hyperbot/local-app/desktop";
import { $, api, applyOutputChange, automationLabel, avatar, ChatError, choiceOptions, controls, formValues, h, isDone, labels,
  mergeRunPreview, notice, observeEvents, PendingSubmissions, segment, submitted, time, type EventFeed } from "@hyperbot/local-app/view";

type Workspace = { user: LocalUser; features: string[]; bots: Bot[] };
const connectionLabels = { connecting: "连接中", connected: "实时更新", reconnecting: "正在重连…",
  offline: "连接已断开", unavailable: "任务不可用" };
type Selection = {
  id: string; summary?: RunSummary; actions: ActionRequest[]; artifacts: Artifact[]; inputs: Artifact[];
  deliveries: ResultDelivery[]; events: Map<number, RunEvent>;
  cursor: number; terminalAttempt?: number; sequence: number; connection: keyof typeof connectionLabels;
  stream?: EventFeed; handoffDelivery?: { runId: string; feed: EventFeed }; reload?: ReturnType<typeof setTimeout>;
};

const root = $("#app");
const pendingTasks = new PendingSubmissions("hyperbot.pending-workbench-tasks");
const rendered = new WeakMap<HTMLElement, string>();
const dateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
let workspace: Workspace | undefined;
let selection: Selection | undefined;
let page: RunPage = { items: [], before: null };
let state: RunState | undefined;
let listSequence = 0;
let loadedOlder = false;
let timer: ReturnType<typeof setInterval> | undefined;
let listFeed: EventFeed | undefined;
let listFeedUnavailable = false;
let listReload: ReturnType<typeof setTimeout> | undefined;

const pathOf = (id: string) => `/api/runs/${segment(id)}`;
const supports = (feature: string) => workspace?.features.includes(feature) ?? false;
const runTime = (date: string | null) => date ? dateTime.format(new Date(date)) : "";

function markup(element: HTMLElement, html: string) {
  if (rendered.get(element) === html) return;
  rendered.set(element, html);
  element.innerHTML = html;
}

function signIn() {
  root.innerHTML = `<main class="sign-in"><div class="login-card"><div class="brand"><span class="mark">H</span>Hyperbot</div>
    <h1>登录任务工作台</h1><form id="sign-in"><label>访问密钥<input type="password" name="key" required autofocus autocomplete="current-password"></label>
      <button class="primary" type="submit">进入工作台</button></form></div></main>`;
  root.setAttribute("aria-busy", "false");
  const form = $<HTMLFormElement>("#sign-in");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      await api("/api/sign-in", { key: formValues(form)("key") });
      await boot();
    });
  };
}

async function boot() {
  stopListUpdates();
  try { workspace = await api<Workspace>("/api/workspace"); }
  catch (error) {
    if (error instanceof ChatError && error.code === "sign_in_required") return signIn();
    root.innerHTML = `<main class="sign-in"><div class="login-card"><h1>无法打开工作台</h1>
      <p>${h(error instanceof Error ? error.message : error)}</p><button type="button" data-cmd="retry-boot">重试</button></div></main>`;
    root.setAttribute("aria-busy", "false");
    return;
  }
  root.innerHTML = `<header class="topbar">
    <div class="brand"><span class="mark">H</span>Hyperbot <span class="product">任务工作台</span></div>
    <div class="actions">${supports("action-inbox-events") ? '<button type="button" class="quiet" data-cmd="inbox">待我处理</button>' : ""}
      <span class="identity">${avatar(workspace.user.name, "user")}${h(workspace.user.name)}</span>
      <button type="button" class="quiet" data-cmd="sign-out" aria-label="退出登录">退出</button></div>
    </header><main class="workspace">
    <section class="queue" aria-labelledby="tasks-title">
      <div class="queue-heading"><h1 id="tasks-title">任务</h1>
        ${supports("direct-runs") ? '<button type="button" class="primary" data-cmd="create-task">＋ 新建任务</button>' : ""}</div>
      <div class="queue-controls"><label>任务状态<select id="state-filter">
        <option value="">全部</option>${Object.entries(labels).map(([value, label]) => `<option value="${h(value)}">${h(label)}</option>`).join("")}</select></label>
        <button class="quiet" type="button" data-cmd="refresh">刷新</button></div>
      <div id="task-list" aria-live="off"></div>
      ${supports("direct-runs") ? '<button type="button" class="link-button create-bot" data-cmd="create-bot">新建 Bot</button>' : ""}
    </section>
    <section class="detail" id="task-detail" aria-label="任务详情"></section>
    </main>`;
  root.setAttribute("aria-busy", "false");
  $<HTMLSelectElement>("#state-filter").onchange = () => {
    state = ($<HTMLSelectElement>("#state-filter").value || undefined) as RunState | undefined;
    void refreshList().catch(notice);
  };
  const activeWorkspace = workspace;
  const linkedTask = selectedFromHash();
  const initialList = refreshList();
  const initialListSequence = listSequence;
  const list = initialList.catch((error: unknown) => {
    if (workspace !== activeWorkspace || initialListSequence !== listSequence) return;
    markup($("#task-list"), "<p class=\"empty\">暂时无法读取任务。</p>");
    notice(error);
  });
  if (linkedTask) await select(linkedTask, false);
  await list;
  if (workspace !== activeWorkspace) return;
  if (!linkedTask && !selection) {
    const first = page.items[0];
    if (first) await select(first.run.id, false);
    else drawEmpty();
  }
  if (workspace !== activeWorkspace) return;
  if (!listFeed) startListPolling();
}

function stopListUpdates() {
  listFeed?.close();
  listFeed = undefined;
  listFeedUnavailable = false;
  clearTimeout(listReload);
  listReload = undefined;
  clearInterval(timer);
  timer = undefined;
}

function scheduleListRefresh() {
  if (!workspace || loadedOlder || document.hidden || listReload) return;
  listReload = setTimeout(() => {
    listReload = undefined;
    if (workspace && !loadedOlder && !document.hidden) void refreshList().catch(() => {});
  }, 90);
}

function startListPolling() {
  timer ??= setInterval(scheduleListRefresh, 5000);
}

function startListFeed(cursor: number) {
  if (listFeed || listFeedUnavailable) return;
  clearInterval(timer);
  timer = undefined;
  listFeed = observeEvents<RunEvent>("/api/events", cursor, (event) => {
    if (event.type === "run.state_changed") scheduleListRefresh();
  }, (status, reconnected) => {
    if (status === "unavailable") {
      listFeed = undefined;
      listFeedUnavailable = true;
      startListPolling();
    }
    if (reconnected) scheduleListRefresh();
  });
}

function statusTag(runState: RunState) {
  return `<span class="status" data-state="${runState}">${h(labels[runState])}</span>`;
}

function groupOrSession(item: RunSummary) {
  return item.groupName ?? (item.run.conversationId ? "私聊会话" : "独立任务");
}

function taskLabel(input: string) {
  const first = input.trim().split("\n")[0];
  return first.length > 85 ? `${first.slice(0, 84).toWellFormed()}…` : first;
}

async function refreshList(older = false) {
  if (!workspace || !supports("run-list")) return;
  const generation = ++listSequence;
  const query = new URLSearchParams();
  if (state) query.set("state", state);
  if (older && page.before) {
    loadedOlder = true;
    query.set("before", page.before);
  }
  if (!older && !listFeed && !listFeedUnavailable && supports("run-event-feed")) query.set("includeEventCursor", "1");
  const next = await api<RunPage>(`/api/runs?${query}`);
  if (!workspace || generation !== listSequence) return;
  const previous = new Map(page.items.map((item) => [item.run.id, item]));
  if (older) {
    for (const item of next.items) previous.set(item.run.id, item);
    page = { before: next.before, items: [...previous.values()] };
  } else {
    loadedOlder = false;
    page = next;
  }
  drawList();
  if (next.eventCursor !== undefined && supports("run-event-feed")) startListFeed(next.eventCursor);
}

function drawList() {
  const node = $("#task-list");
  const activeId = node.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
  markup(node, page.items.length
    ? `<ul class="task-list">${page.items.map((item) => `<li><button class="task-row" type="button" data-cmd="select"
      data-id="${h(item.run.id)}" aria-current="${selection?.id === item.run.id ? "true" : "false"}">
      <span class="task-title">${h(taskLabel(item.run.input))}</span>${statusTag(item.run.state)}
      <span class="task-meta">${h(item.botName)} · ${h(groupOrSession(item))}</span>
      <time datetime="${h(item.createdAt)}">${h(runTime(item.createdAt))}</time></button></li>`).join("")}</ul>
      ${page.before ? '<button type="button" class="link-button" data-cmd="older">加载更早的任务</button>' : ""}`
    : `<p class="empty">${state ? "没有处于此状态的任务。" : "这里会显示当前账号可查看的任务。"}</p>`);
  if (activeId) [...node.querySelectorAll<HTMLButtonElement>("button[data-id]")].find(({ dataset }) => dataset.id === activeId)?.focus({ preventScroll: true });
}

function drawEmpty() {
  $("#task-detail").innerHTML = `<div class="empty detail-empty"><h2>选择一个任务</h2><p>在这里查看执行步骤、待办和交付文件。</p></div>`;
}

function selectedFromHash() {
  return /^#run\/([a-zA-Z0-9-]{1,64})$/.exec(location.hash)?.[1];
}

function clearSelection() {
  selection?.stream?.close();
  selection?.handoffDelivery?.feed.close();
  clearTimeout(selection?.reload);
  selection = undefined;
}

async function select(id: string, updateHistory = true) {
  if (selection?.id === id && selection.summary) {
    document.querySelector("#detail-heading")?.scrollIntoView({ block: "nearest" });
    return;
  }
  clearSelection();
  const current: Selection = { id, actions: [], artifacts: [], inputs: [], deliveries: [], events: new Map(),
    cursor: 0, sequence: 0, connection: "connecting" };
  selection = current;
  const destination = `#run/${id}`;
  if (destination !== location.hash) {
    if (updateHistory) history.pushState(null, "", destination);
    else if (!selectedFromHash()) history.replaceState(null, "", destination);
  }
  drawList();
  $("#task-detail").innerHTML = `<div class="detail-shell">
    <div id="detail-heading" tabindex="-1"><p class="empty">正在读取任务…</p></div>
    <div id="detail-actions"></div><div id="detail-output"></div>
    <section class="panel"><div class="panel-title"><h3>执行记录</h3><span id="event-status" class="muted" role="status">连接中</span></div>
      <ol id="timeline" class="timeline"></ol></section></div>`;
  try { await refreshDetail(current); }
  catch (error) {
    if (selection === current) {
      $("#task-detail").innerHTML = `<div class="empty detail-empty"><h2>无法打开任务</h2>
        <p>${h(error instanceof Error ? error.message : error)}</p>
        <button type="button" data-cmd="retry-detail">重试任务详情</button></div>`;
    }
    return;
  }
  if (selection !== current) return;
  subscribe(current);
  const heading = $("#detail-heading");
  if (updateHistory) heading.focus({ preventScroll: true });
  if (updateHistory && matchMedia("(max-width: 780px)").matches) heading.scrollIntoView({ block: "start" });
}

async function refreshDetail(current: Selection) {
  const generation = ++current.sequence;
  const path = pathOf(current.id);
  const summaryResult = api<RunSummary>(`${path}/summary`);
  const [summary, actions, artifacts, inputs, deliveries] = await Promise.all([
    summaryResult, api<ActionRequest[]>(`/api/actions?runId=${segment(current.id)}`),
    api<Artifact[]>(`${path}/artifacts`), supports("group-artifacts") ? api<Artifact[]>(`${path}/input-artifacts`) : [],
    summaryResult.then(async ({ canManage, delegated, run }) => {
      if (!canManage || delegated || !run.groupId || !supports("result-delivery")) return [];
      const [own, handoff] = await Promise.all([
        api<ResultDelivery[]>(`${path}/deliveries`),
        run.childRunId && run.state === "succeeded" ? api<ResultDelivery[]>(`${pathOf(run.childRunId)}/deliveries`) : [],
      ]);
      return [...own, ...handoff.filter(({ artifactId }) => artifactId === null)];
    }),
  ]);
  if (selection !== current || generation !== current.sequence) return;
  current.summary = { ...summary, run: mergeRunPreview(summary.run, current.summary?.run) };
  current.actions = actions;
  current.artifacts = artifacts;
  current.inputs = inputs;
  current.deliveries = deliveries;
  if (page.items.some(({ run }) => run.id === current.id)) {
    page.items = page.items.flatMap((entry) => entry.run.id !== current.id ? [entry] : !state || summary.run.state === state ? [summary] : []);
    drawList();
  }
  drawDetail(current);
  drawTimeline(current);
  followHandoffDelivery(current, deliveries.find(({ runId }) => runId !== current.id)?.runId);
}

function drawDetail(current: Selection) {
  const summary = current.summary;
  if (!summary) return;
  const { run, botName, canManage, delegated, createdAt, canRetryHandoff, canRetryAutomation, failureStage } = summary;
  const canPublish = canManage && !delegated;
  const canReuse = supports("run-input-artifacts");
  const fileActions = { canStartTask: canReuse, canPreview: supports("artifact-preview") };
  const output = run.output ?? run.outputPreview;
  const pending = current.deliveries.filter(({ status }) => status === "pending");
  const ownedComputer = supports("bot-computer") && workspace?.bots.some((bot) => bot.id === run.botId && !bot.shared);
  markup($("#detail-heading"), `<header class="detail-heading"><div class="detail-meta">
    ${avatar(botName)}<div><p>${h(botName)}</p><small>${h(groupOrSession(summary))}
      ${run.triggerSource ? ` · ${h(automationLabel(run))}` : ""}${createdAt ? ` · ${h(runTime(createdAt))}` : ""}</small></div>
    <div class="heading-controls">${statusTag(run.state)}</div></div>
    <h2>${h(taskLabel(run.input))}</h2>
    <div class="actions run-controls">
      ${ownedComputer ? desktopButton(run.botId, botName, canManage && !isDone(run.state) ? run.id : undefined, undefined, run.attempt ?? 0) : ""}
      ${canManage && !isDone(run.state) ? `<button type="button" class="quiet" data-cmd="cancel" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">停止任务</button>` : ""}
      ${supports("handoff-retry") && (canRetryHandoff ?? (canPublish && run.parentRunId && run.state === "failed"))
        ? `<button type="button" data-cmd="retry-handoff" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">重试接手</button>` : ""}
      ${canRetryAutomation ? `<button type="button" data-cmd="retry-automation" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">重试自动化</button>` : ""}
      ${run.parentRunId ? `<button type="button" data-cmd="select" data-id="${h(run.parentRunId)}">查看上游任务</button>` : ""}
      ${run.childRunId ? `<button type="button" data-cmd="select" data-id="${h(run.childRunId)}">查看接手任务</button>` : ""}</div>
    </header>`);
  markup($("#detail-actions"), current.actions.map((action) => actionCard(action, botName)).join(""));
  markup($("#detail-output"), `<section class="panel"><h3>任务指令</h3><p class="reading">${h(run.input)}</p></section>
    ${current.inputs.length ? `<section class="panel"><h3>输入文件</h3>${current.inputs.map((item) => artifactLink(item, fileActions)).join("")}</section>` : ""}
    ${output || (run.error && run.state !== "cancelled") || current.artifacts.length ? `<section class="panel">
      <h3>任务结果</h3>
      ${output ? `<p class="reading"${run.output === null ? " data-stream-output" : ""}>${h(output)}</p>` : ""}
      ${failureStage ? `<p class="muted">${h(failureStageName[failureStage])}</p>` : ""}
      ${run.error && run.state !== "cancelled" ? `<p class="failure">${h(failure(run.error))}</p>` : ""}
      ${current.artifacts.map((item) => artifactLink(item, { ...fileActions,
        canPublish: canPublish && !!run.groupId && !pending.some(({ artifactId }) => artifactId === item.id) })).join("")}</section>` : ""}
    ${pending.length ? `<section class="panel"><h3>待投递</h3>${pending.map((item) => {
      const title = item.runId !== run.id ? "接手 Bot 的群聊回复"
        : item.artifactId ? current.artifacts.find(({ id }) => id === item.artifactId)?.name ?? "任务文件" : "群聊回复";
      return `<p>${h(title)} <button type="button" data-cmd="retry-delivery" data-id="${h(item.id)}"
        aria-label="${h(`重试投递 ${title}`)}">重试投递</button></p>`;
    }).join("")}</section>` : ""}`);
}

function drawTimeline(current: Selection) {
  const run = current.summary?.run;
  const archived = run && isDone(run.state) && current.terminalAttempt === (run.attempt ?? 0);
  const waitingForDelivery = current.deliveries.some(({ status }) => status === "pending");
  $("#event-status").textContent = current.connection === "connected" && archived
    ? (waitingForDelivery ? "等待投递" : "归档完成") : connectionLabels[current.connection];
  const events = [...current.events.values()].sort((left, right) => left.id - right.id);
  markup($("#timeline"), events.length ? events.map((event) => {
    const label = event.type === "run.state_changed" ? labels[event.state]
      : event.type === "action.required" ? "请求用户处理"
      : event.type === "action.resolved" ? "用户已处理"
      : event.type === "action.expired" ? "处理请求已关闭"
      : event.type === "run.delivery_changed" ? (event.delivery.status === "published" ? "群聊投递完成" : "群聊投递待重试")
      : "已共享产物";
    const error = event.type === "run.state_changed" && event.error;
    const stage = event.type === "run.state_changed" && event.failureStage;
    return `<li><span>${h(label)}${stage ? ` · ${h(failureStageName[stage])}` : ""}${error ? ` · ${h(failure(error))}` : ""}</span>
      <time datetime="${h(event.at)}">${time(event.at)}</time></li>`;
  }).join("") : "<li class=\"muted\">正在读取记录。</li>");
}

function scheduleDetailRefresh(current: Selection) {
  if (current.reload) return;
  current.reload = setTimeout(() => {
    current.reload = undefined;
    void refreshDetail(current).catch((error: unknown) => {
      if (selection === current && (!(error instanceof ChatError) || error.code !== "network_offline")) notice(error);
    });
  }, 55);
}

function followHandoffDelivery(current: Selection, runId: string | undefined) {
  if (current.handoffDelivery?.runId === runId) return;
  current.handoffDelivery?.feed.close();
  current.handoffDelivery = undefined;
  if (!runId) return;
  const feed = observeEvents<RunEvent>(`${pathOf(runId)}/events?follow=1`, 0, (event) => {
    if (selection !== current || event.type !== "run.delivery_changed" || event.delivery.artifactId !== null) return;
    current.events.set(event.id, event);
    if (event.delivery.status === "published") current.handoffDelivery?.feed.close();
    drawTimeline(current);
    scheduleDetailRefresh(current);
  }, (_status, reconnected) => {
    if (selection === current && reconnected) scheduleDetailRefresh(current);
  });
  current.handoffDelivery = { runId, feed };
}

function subscribe(current: Selection) {
  current.stream = observeEvents<RunEvent>(`${pathOf(current.id)}/events?follow=1`, current.cursor, (event) => {
    if (selection !== current) return;
    current.cursor = event.id;
    if (event.type === "run.output_changed") {
      const summary = current.summary;
      const run = summary && applyOutputChange(summary.run, event.change);
      if (!run) scheduleDetailRefresh(current);
      else if (run !== summary.run) {
        current.summary = { ...summary, run };
        drawDetail(current);
      }
      return;
    }
    current.events.set(event.id, event);
    if (event.type === "run.state_changed") current.terminalAttempt = isDone(event.state) ? (event.attempt ?? 0) : undefined;
    drawTimeline(current);
    scheduleDetailRefresh(current);
  }, (state, reconnected) => {
    if (selection !== current) return;
    current.connection = state;
    drawTimeline(current);
    if (reconnected) scheduleDetailRefresh(current);
  });
}

function newBot(initialFile?: Artifact) {
  const dialog = controls("新建 Bot", `<form id="new-bot" class="sheet-body">
    <label>Bot 名称<input name="name" required maxlength="100"></label>
    <label>Bot 指令<textarea name="instructions" required maxlength="4000" rows="4"></textarea></label>
    <button class="primary" type="submit">创建 Bot</button></form>`);
  const form = $<HTMLFormElement>("#new-bot");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const get = formValues(form);
      const bot = await api<Bot>("/api/bots", { name: get("name"), instructions: get("instructions") });
      workspace?.bots.push(bot);
      dialog.close();
      newTask(bot.id, initialFile);
    });
  };
}

function newTask(botId = "", initialFile?: Artifact) {
  if (!workspace?.bots.length) return newBot(initialFile);
  const activeWorkspace = workspace;
  const dialog = controls("新建任务", `<form id="new-task" class="sheet-body">
    <label>执行 Bot<select name="botId" required>${choiceOptions(workspace.bots)}</select></label>
    <label>任务说明<textarea name="input" rows="5" required maxlength="12000" placeholder="描述你希望 Bot 交付的结果"></textarea></label>
    <label>关联会话<select name="conversationId"><option value="">无，作为独立任务运行</option></select></label>
    ${initialFile ? `<div class="artifact" id="task-attachment"><span>输入文件 · ${h(initialFile.name)}</span>
      <button type="button" id="remove-task-attachment" aria-label="${h(`移除文件 ${initialFile.name}`)}">移除</button></div>` : ""}
    <button class="primary" type="submit">提交任务</button></form>`);
  const form = $<HTMLFormElement>("#new-task");
  const bots = $<HTMLSelectElement>('[name="botId"]', form);
  const conversations = $<HTMLSelectElement>('[name="conversationId"]', form);
  const without = '<option value="">无，作为独立任务运行</option>';
  let file = initialFile;
  const remove = form.querySelector<HTMLButtonElement>("#remove-task-attachment");
  if (remove) remove.onclick = () => {
    file = undefined;
    form.querySelector("#task-attachment")?.remove();
    form.querySelector("textarea")?.focus();
  };
  let lookup = 0;
  if (botId) bots.value = botId;
  async function loadConversations() {
    const serial = ++lookup;
    const id = bots.value;
    conversations.innerHTML = without;
    conversations.disabled = true;
    try {
      const items = await api<Conversation[]>(`/api/bots/${segment(id)}/conversations`);
      if (serial !== lookup) return;
      conversations.innerHTML = without + choiceOptions(items.map((item, index) =>
        ({ id: item.id, name: `会话 ${items.length - index}` }))) + '<option value="new">新建会话</option>';
    } catch (error) { if (serial === lookup) notice(error); }
    finally { if (serial === lookup) conversations.disabled = false; }
  }
  bots.onchange = () => void loadConversations();
  void loadConversations();
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const get = formValues(form);
      const bot = get("botId");
      const input = get("input");
      const target = get("conversationId");
      const artifactIds = file ? [file.id] : undefined;
      const pending = await pendingTasks.prepare([activeWorkspace.user.id, bot, input, target, artifactIds]);
      if (workspace !== activeWorkspace || !form.isConnected || !dialog.open) return;
      if (target === "new" && !pending.conversationId) {
        pending.conversationId = (await api<Conversation>(`/api/bots/${segment(bot)}/conversations`, { key: pending.key })).id;
        if (workspace !== activeWorkspace || !form.isConnected || !dialog.open) return;
        pendingTasks.save(pending);
      }
      const run = await api<Run>("/api/runs", { botId: bot, input, key: pending.key,
        conversationId: target === "new" ? pending.conversationId : target || undefined,
        artifactIds });
      pendingTasks.complete(pending);
      dialog.close();
      state = undefined;
      $<HTMLSelectElement>("#state-filter").value = "";
      await refreshList();
      await select(run.id);
    });
  };
}

function openInbox() {
  const dialog = controls("待我处理", '<div class="sheet-body" data-inbox><p role="status">正在读取待办…</p></div>');
  const content = $("[data-inbox]", dialog);
  const active = () => dialog.open && content.isConnected;
  let feed: EventFeed | undefined;
  let generation = 0;
  async function refresh() {
    const request = ++generation;
    try {
      const snapshot = await api<ActionInboxSnapshot>("/api/actions/inbox");
      if (!active() || request !== generation) return;
      const focused = content.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.action : undefined;
      markup(content, snapshot.items.length ? `<ul class="task-list">${snapshot.items.map((action) => {
        const summary = page.items.find(({ run }) => run.id === action.runId) ??
          (selection?.id === action.runId ? selection.summary : undefined);
        const botName = summary?.botName ?? workspace?.bots.find(({ id }) => id === action.botId)?.name ?? "Bot";
        const title = summary && taskLabel(summary.run.input);
        const label = action.kind === "approval" ? "请求确认" : action.kind === "takeover" ? "需要接管电脑" : "需要你的回答";
        const reason = action.kind === "approval" ? action.parameters.name ?? action.toolName
          : action.kind === "takeover" ? action.parameters.reason : action.parameters.question;
        return `<li class="action-card"><h3>${h(label)} · ${h(botName)}</h3>
          ${title ? `<p>${h(title)}</p>` : ""}<p class="reading">${h(reason)}</p>
          <button type="button" data-cmd="inbox-task" data-id="${h(action.runId)}" data-action="${h(action.id)}"
            aria-label="${h(`打开任务 · ${title ?? `${botName} · ${label}`}`)}">打开任务</button></li>`;
      }).join("")}</ul>` : '<p role="status">没有待处理的请求。</p>');
      if (focused) (content.querySelector<HTMLButtonElement>(`[data-action="${CSS.escape(focused)}"]`) ??
        dialog.querySelector<HTMLButtonElement>("button[data-close]"))?.focus({ preventScroll: true });
      feed ??= observeEvents<ActionInboxEvent>("/api/actions/events", snapshot.eventCursor, refresh, (status, reconnected) => {
        if (!active()) return;
        if (status === "unavailable") feed = undefined;
        if (reconnected) void refresh();
      });
    } catch {
      if (active() && request === generation) markup(content, '<p role="status">暂时无法读取待办。</p><button type="button" data-inbox-retry>重试</button>');
    }
  }
  content.onclick = (event) => {
    if (event.target instanceof Element && event.target.closest("[data-inbox-retry]")) void refresh();
  };
  dialog.addEventListener("close", () => feed?.close(), { once: true });
  void refresh();
}

async function resolveAction(id: string, decision: string, text?: string) {
  const current = selection;
  await api(`/api/actions/${segment(id)}`, { decision, text });
  if (current && selection === current) await refreshDetail(current);
}

async function perform(button: HTMLButtonElement) {
  const { cmd, id = "" } = button.dataset;
  const current = selection;
  switch (cmd) {
    case "retry-boot": return boot();
    case "sign-out":
      await api("/api/sign-out", {});
      pendingTasks.clear();
      clearSelection();
      stopListUpdates();
      workspace = undefined;
      listSequence++;
      page = { items: [], before: null };
      state = undefined;
      return signIn();
    case "select": return select(id);
    case "inbox": return openInbox();
    case "inbox-task": {
      button.closest("dialog")?.close();
      if (current?.id === id && current.summary) await refreshDetail(current);
      else await select(id);
      if (selection?.id === id && button.dataset.action) {
        const card = document.querySelector<HTMLElement>(`#detail-actions [data-action-id="${CSS.escape(button.dataset.action)}"]`);
        card?.focus();
      }
      break;
    }
    case "retry-detail": return current && select(current.id);
    case "create-bot": return newBot();
    case "create-task": return newTask();
    case "preview-artifact": return openArtifactPreview(id);
    case "task-from-artifact":
      if (current) {
        const file = [...current.artifacts, ...current.inputs].find((item) => item.id === id);
        if (file) return newTask(current.summary?.run.botId, file);
      }
      break;
    case "refresh": return Promise.all([refreshList(),
      current && (current.summary ? refreshDetail(current) : select(current.id, false))]);
    case "older": return refreshList(true);
    case "cancel":
      try { await api(`${pathOf(id)}/cancel`, { expectedAttempt: Number(button.dataset.attempt) }); }
      catch (error) {
        if (current?.id === id && selection === current && error instanceof ChatError && error.code === "run_attempt_changed") {
          await refreshDetail(current).catch(() => {});
        }
        throw error;
      }
      if (current?.id === id && selection === current) await refreshDetail(current);
      break;
    case "retry-handoff":
    case "retry-automation":
      await api(`${pathOf(id)}/${cmd}`, { key: crypto.randomUUID(), expectedAttempt: Number(button.dataset.attempt) });
      if (current?.id === id && selection === current) await refreshDetail(current);
      break;
    case "resolve": return resolveAction(id, button.dataset.decision ?? "", button.dataset.answer);
    case "retry-delivery": {
      const pending = current?.deliveries.find((delivery) => delivery.id === id && delivery.status === "pending");
      if (current && pending) {
        const delivery = await api<ResultDelivery>(`${pathOf(pending.runId)}/deliveries/${segment(id)}/retry`, {});
        if (selection === current) await refreshDetail(current);
        if (delivery.status === "pending") notice("投递暂未完成。已保存的结果仍可查看。");
      }
      break;
    }
    case "publish":
      try { await api(`/api/artifacts/${segment(id)}/publish`, {}); }
      finally { if (current && selection === current) await refreshDetail(current); }
      break;
    case "desktop":
      return openDesktop({ botId: id, name: button.dataset.name ?? "Bot", runId: button.dataset.run || undefined,
        actionId: button.dataset.action || undefined, expectedAttempt: button.dataset.attempt ? Number(button.dataset.attempt) : undefined,
      }, () => { if (current) void refreshDetail(current).catch(notice); });
  }
}

document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-cmd]") : null;
  if (!button || button.disabled) return;
  button.disabled = button.dataset.cmd !== "preview-artifact";
  void perform(button).catch(notice).finally(() => { button.disabled = false; });
});
document.addEventListener("submit", (event) => {
  if (!(event.target instanceof HTMLFormElement) || !event.target.matches(".answer-form")) return;
  event.preventDefault();
  const form = event.target;
  const answer = formValues(form)("answer");
  if (answer) void submitted(form, () => resolveAction(form.dataset.id!, "answer", answer));
});
document.addEventListener("visibilitychange", scheduleListRefresh);
window.addEventListener("popstate", () => {
  if (!workspace) return;
  const id = selectedFromHash();
  if (id) void select(id, false);
  else { clearSelection(); drawList(); drawEmpty(); }
});
void boot();
