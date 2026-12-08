import type { ActionInboxEvent, ActionInboxSnapshot, ActionRequest, Artifact, Bot, Conversation, LocalUser, ResultDelivery, Run, RunEvent, RunPage, RunState,
  RunSummary } from "@hyperbot/contracts";
import { hostExecutionInputLimit } from "@hyperbot/contracts";
import { actionCard, artifactLink, failure, failureStageName, openArtifactPreview, uploadAttachments } from "@hyperbot/local-app/actions";
import { desktopButton, openDesktop } from "@hyperbot/local-app/desktop";
import { $, api, applyOutputChange, automationLabel, avatar, ChatError, choiceOptions, controls, errorMessage, formValues, h, isDone, labels,
  mergeRunPreview, notice, noticeError, observeEvents, PendingSubmissions, readJson, request, segment, submitted, time, type EventFeed } from "@hyperbot/local-app/view";

type Workspace = { user: LocalUser; features: string[]; bots: Bot[] };
const connectionLabels = { connecting: "Connecting", connected: "Live updates", reconnecting: "Reconnecting…",
  offline: "Disconnected", unavailable: "Task unavailable" };
type Selection = {
  id: string; summary?: RunSummary; actions: ActionRequest[]; artifacts: Artifact[]; inputs: Artifact[];
  deliveries: ResultDelivery[]; deliveryTargets: string[]; deliverySequence: number;
  deliveryStatus: "checking" | "current" | "unavailable"; events: Map<number, RunEvent>;
  cursor: number; terminalAttempt?: number; sequence: number; connection: keyof typeof connectionLabels;
  stream?: EventFeed; handoffDelivery?: { runId: string; feed: EventFeed }; reload?: ReturnType<typeof setTimeout>;
};

const root = $("#app");
const pendingTasks = new PendingSubmissions("hyperbot.pending-workbench-tasks");
const rendered = new WeakMap<HTMLElement, string>();
const dateTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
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
    <h1>Sign in to the task workbench</h1><form id="sign-in"><label>Access key<input type="password" name="key" required autofocus autocomplete="current-password"></label>
      <button class="primary" type="submit">Open workbench</button></form></div></main>`;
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
    root.innerHTML = `<main class="sign-in"><div class="login-card"><h1>Could not open the workbench</h1>
      <p>${h(errorMessage(error))}</p><button type="button" data-cmd="retry-boot">Retry</button></div></main>`;
    root.setAttribute("aria-busy", "false");
    return;
  }
  root.innerHTML = `<header class="topbar">
    <div class="brand"><span class="mark">H</span>Hyperbot <span class="product">Task Workbench</span></div>
    <div class="actions">${supports("action-inbox-events") ? '<button type="button" class="quiet" data-cmd="inbox">Needs attention</button>' : ""}
      <span class="identity">${avatar(workspace.user.name, "user")}${h(workspace.user.name)}</span>
      <button type="button" class="quiet" data-cmd="sign-out" aria-label="Sign out">Sign out</button></div>
    </header><main class="workspace">
    <section class="queue" aria-labelledby="tasks-title">
      <div class="queue-heading"><h1 id="tasks-title">Tasks</h1>
        ${supports("direct-runs") ? '<button type="button" class="primary" data-cmd="create-task">+ New task</button>' : ""}</div>
      <div class="queue-controls"><label>Task status<select id="state-filter">
        <option value="">All</option>${Object.entries(labels).map(([value, label]) => `<option value="${h(value)}">${h(label)}</option>`).join("")}</select></label>
        <button class="quiet" type="button" data-cmd="refresh">Refresh</button></div>
      <div id="task-list" aria-live="off"></div>
      ${supports("direct-runs") ? '<button type="button" class="link-button create-bot" data-cmd="create-bot">New Bot</button>' : ""}
    </section>
    <section class="detail" id="task-detail" aria-label="Task details"></section>
    </main>`;
  root.setAttribute("aria-busy", "false");
  $<HTMLSelectElement>("#state-filter").onchange = () => {
    state = ($<HTMLSelectElement>("#state-filter").value || undefined) as RunState | undefined;
    void refreshList().catch(noticeError);
  };
  const activeWorkspace = workspace;
  const linkedTask = selectedFromHash();
  const initialList = refreshList();
  const initialListSequence = listSequence;
  const list = initialList.catch((error: unknown) => {
    if (workspace !== activeWorkspace || initialListSequence !== listSequence) return;
    markup($("#task-list"), "<p class=\"empty\">Could not load tasks.</p>");
    noticeError(error);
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
  return item.groupName ?? (item.run.conversationId ? "Private conversation" : "Standalone task");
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
      ${page.before ? '<button type="button" class="link-button" data-cmd="older">Load earlier tasks</button>' : ""}`
    : `<p class="empty">${state ? "No tasks in this state." : "Tasks available to this account will appear here."}</p>`);
  if (activeId) [...node.querySelectorAll<HTMLButtonElement>("button[data-id]")].find(({ dataset }) => dataset.id === activeId)?.focus({ preventScroll: true });
}

function drawEmpty() {
  $("#task-detail").innerHTML = `<div class="empty detail-empty"><h2>Select a task</h2><p>Review execution steps, requests, and delivered files here.</p></div>`;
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
  const current: Selection = { id, actions: [], artifacts: [], inputs: [], deliveries: [], deliveryTargets: [],
    deliverySequence: 0, deliveryStatus: "current", events: new Map(),
    cursor: 0, sequence: 0, connection: "connecting" };
  selection = current;
  const destination = `#run/${id}`;
  if (destination !== location.hash) {
    if (updateHistory) history.pushState(null, "", destination);
    else if (!selectedFromHash()) history.replaceState(null, "", destination);
  }
  drawList();
  $("#task-detail").innerHTML = `<div class="detail-shell">
    <div id="detail-heading" tabindex="-1"><p class="empty">Loading task…</p></div>
    <div id="detail-actions"></div><div id="detail-output"></div>
    <section class="panel"><div class="panel-title"><h3>Execution history</h3><span id="event-status" class="muted" role="status">Connecting</span></div>
      <ol id="timeline" class="timeline"></ol></section></div>`;
  try { await refreshDetail(current); }
  catch (error) {
    if (selection === current) {
      $("#task-detail").innerHTML = `<div class="empty detail-empty"><h2>Could not open task</h2>
        <p>${h(errorMessage(error))}</p>
        <button type="button" data-cmd="retry-detail">Reload task details</button></div>`;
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
  const [summary, actions, artifacts, inputs] = await Promise.all([
    api<RunSummary>(`${path}/summary`), api<ActionRequest[]>(`/api/actions?runId=${segment(current.id)}`),
    api<Artifact[]>(`${path}/artifacts`), supports("group-artifacts") ? api<Artifact[]>(`${path}/input-artifacts`) : [],
  ]);
  if (selection !== current || generation !== current.sequence) return;
  current.summary = { ...summary, run: mergeRunPreview(summary.run, current.summary?.run) };
  current.actions = actions;
  current.artifacts = artifacts;
  current.inputs = inputs;
  updateDeliveryTargets(current, summary);
  if (page.items.some(({ run }) => run.id === current.id)) {
    page.items = page.items.flatMap((entry) => entry.run.id !== current.id ? [entry] : !state || summary.run.state === state ? [summary] : []);
    drawList();
  }
  drawDetail(current);
  drawTimeline(current);
  void refreshDeliveryStatus(current);
}

function updateDeliveryTargets(current: Selection, { canManage, delegated, run }: RunSummary) {
  const targets = canManage && !delegated && run.groupId && supports("result-delivery") ? [run.id] : [];
  if (targets.length && run.childRunId && run.state === "succeeded") targets.push(run.childRunId);
  if (targets.length === current.deliveryTargets.length && targets.every((id, index) => id === current.deliveryTargets[index])) return;
  current.deliveryTargets = targets;
  current.deliveries = current.deliveries.filter(({ runId }) => targets.includes(runId));
  current.deliveryStatus = targets.length ? "checking" : "current";
  followHandoffDelivery(current, targets[1]);
}

async function refreshDeliveryStatus(current: Selection) {
  const targets = current.deliveryTargets;
  if (!targets.length) return;
  const sequence = ++current.deliverySequence;
  const signal = AbortSignal.timeout(8_000);
  const snapshots = await Promise.allSettled(targets.map(async (id) =>
    readJson<ResultDelivery[]>(await request(`${pathOf(id)}/deliveries`, { signal }), signal)));
  if (selection !== current || targets !== current.deliveryTargets || sequence !== current.deliverySequence) return;
  current.deliveries = snapshots.flatMap((snapshot, index) =>
    snapshot.status === "fulfilled" ? snapshot.value.filter(({ artifactId }) => index === 0 || artifactId === null) : []);
  current.deliveryStatus = snapshots.some(({ status }) => status === "rejected") ? "unavailable" : "current";
  drawDetail(current);
  drawTimeline(current);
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
      ${canManage && !isDone(run.state) ? `<button type="button" class="quiet" data-cmd="cancel" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">Stop task</button>` : ""}
      ${supports("handoff-retry") && (canRetryHandoff ?? (canPublish && run.parentRunId && run.state === "failed"))
        ? `<button type="button" data-cmd="retry-handoff" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">Retry handoff</button>` : ""}
      ${canRetryAutomation ? `<button type="button" data-cmd="retry-automation" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">Retry automation</button>` : ""}
      ${run.parentRunId ? `<button type="button" data-cmd="select" data-id="${h(run.parentRunId)}">Open parent task</button>` : ""}
      ${run.childRunId ? `<button type="button" data-cmd="select" data-id="${h(run.childRunId)}">Open handoff task</button>` : ""}</div>
    </header>`);
  markup($("#detail-actions"), current.actions.map((action) => actionCard(action, botName)).join(""));
  markup($("#detail-output"), `<section class="panel"><h3>Task instructions</h3><p class="reading">${h(run.input)}</p></section>
    ${current.inputs.length ? `<section class="panel"><h3>Input files</h3>${current.inputs.map((item) => artifactLink(item, fileActions)).join("")}</section>` : ""}
    ${output || (run.error && run.state !== "cancelled") || current.artifacts.length ? `<section class="panel">
      <h3>Task output</h3>
      ${output ? `<p class="reading"${run.output === null ? " data-stream-output" : ""}>${h(output)}</p>` : ""}
      ${failureStage ? `<p class="muted">${h(failureStageName[failureStage])}</p>` : ""}
      ${run.error && run.state !== "cancelled" ? `<p class="failure">${h(failure(run.error))}</p>` : ""}
      ${current.artifacts.map((item) => artifactLink(item, { ...fileActions,
        canPublish: canPublish && !!run.groupId && !pending.some(({ artifactId }) => artifactId === item.id) })).join("")}</section>` : ""}
    ${current.deliveryStatus === "unavailable" ? `<section class="panel"><h3>Delivery status</h3>
      <p role="status">Some delivery receipts could not be loaded.</p>
      <button type="button" data-cmd="refresh-delivery">Refresh delivery status</button></section>` : ""}
    ${pending.length ? `<section class="panel"><h3>Pending delivery</h3>${pending.map((item) => {
      const title = item.runId !== run.id ? "Group reply from the receiving bot"
        : item.artifactId ? current.artifacts.find(({ id }) => id === item.artifactId)?.name ?? "Task file" : "Group reply";
      return `<p>${h(title)} <button type="button" data-cmd="retry-delivery" data-id="${h(item.id)}"
        aria-label="${h(`Retry delivery ${title}`)}">Retry delivery</button></p>`;
    }).join("")}</section>` : ""}`);
}

function drawTimeline(current: Selection) {
  const run = current.summary?.run;
  const archived = run && isDone(run.state) && current.terminalAttempt === (run.attempt ?? 0);
  const deliveryLabel = current.deliveryStatus === "unavailable" ? "Delivery status unavailable"
    : current.deliveryStatus === "checking" ? "Checking delivery"
    : current.deliveries.some(({ status }) => status === "pending") ? "Awaiting delivery" : "Complete";
  $("#event-status").textContent = current.connection === "connected" && archived
    ? deliveryLabel : connectionLabels[current.connection];
  const events = [...current.events.values()].sort((left, right) => left.id - right.id);
  markup($("#timeline"), events.length ? events.map((event) => {
    const label = event.type === "run.state_changed" ? labels[event.state]
      : event.type === "action.required" ? "User input requested"
      : event.type === "action.resolved" ? "Handled"
      : event.type === "action.expired" ? "Request closed"
      : event.type === "run.delivery_changed" ? (event.delivery.status === "published" ? "Group delivery complete" : "Group delivery needs retry")
      : "Shared artifact";
    const error = event.type === "run.state_changed" && event.error;
    const stage = event.type === "run.state_changed" && event.failureStage;
    return `<li><span>${h(label)}${stage ? ` · ${h(failureStageName[stage])}` : ""}${error ? ` · ${h(failure(error))}` : ""}</span>
      <time datetime="${h(event.at)}">${time(event.at)}</time></li>`;
  }).join("") : "<li class=\"muted\">Loading history.</li>");
}

function scheduleDetailRefresh(current: Selection) {
  if (current.reload) return;
  current.reload = setTimeout(() => {
    current.reload = undefined;
    void refreshDetail(current).catch((error: unknown) => {
      if (selection === current && (!(error instanceof ChatError) || error.code !== "network_offline")) noticeError(error);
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
  const dialog = controls("New Bot", `<form id="new-bot" class="sheet-body">
    <label>Bot Name<input name="name" required maxlength="100"></label>
    <label>Bot instructions<textarea name="instructions" required maxlength="4000" rows="4"></textarea></label>
    <button class="primary" type="submit">Create Bot</button></form>`);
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
  const dialog = controls("New task", `<form id="new-task" class="sheet-body">
    <label>Run Bot<select name="botId" required>${choiceOptions(workspace.bots)}</select></label>
    <label>Task description<textarea name="input" rows="5" maxlength="${hostExecutionInputLimit}" placeholder="Describe what the bot should deliver"></textarea></label>
    <label>Linked conversation<select name="conversationId"><option value="">None (run as a standalone task)</option></select></label>
    ${supports("artifact-uploads") ? '<label>Attach files<input name="files" type="file" multiple></label>' : ""}
    <div id="task-attachments"></div>
    <button class="primary" type="submit">Submit task</button></form>`);
  const form = $<HTMLFormElement>("#new-task");
  const bots = $<HTMLSelectElement>('[name="botId"]', form);
  const conversations = $<HTMLSelectElement>('[name="conversationId"]', form);
  const without = '<option value="">None (run as a standalone task)</option>';
  const files = new Map(initialFile ? [[initialFile.id, initialFile]] : []);
  const fileList = $("#task-attachments", form);
  function drawFiles() {
    fileList.hidden = !files.size;
    fileList.innerHTML = [...files.values()].map(({ id, name }) =>
      `<div class="artifact"><span>Input files · ${h(name)}</span>
        <button type="button" data-file="${h(id)}" aria-label="${h(`Remove file ${name}`)}">Remove</button></div>`).join("");
  }
  drawFiles();
  fileList.onclick = (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-file]");
    if (button?.dataset.file) {
      files.delete(button.dataset.file);
      drawFiles();
      form.querySelector("textarea")?.focus();
    }
  };
  const picker = form.querySelector<HTMLInputElement>('input[type="file"]');
  const uploads = new AbortController();
  dialog.addEventListener("close", () => uploads.abort(), { once: true });
  if (picker) picker.onchange = () => {
    const selected = Array.from(picker.files ?? []);
    picker.value = "";
    void submitted(form, async () => {
      picker.disabled = true;
      try { await uploadAttachments(selected, files.size, (file) => { files.set(file.id, file); drawFiles(); }, { signal: uploads.signal }); }
      catch (error) { if (!uploads.signal.aborted) throw error; }
      finally { picker.disabled = false; }
    });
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
        ({ id: item.id, name: `Conversation ${items.length - index}` }))) + '<option value="new">New conversation</option>';
    } catch (error) { if (serial === lookup) noticeError(error); }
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
      if (!input && !files.size) return notice("Describe the task or attach a file.");
      const target = get("conversationId");
      const artifactIds = files.size ? [...files.keys()] : undefined;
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
      if (typeof run.id !== "string" || !run.id) throw new ChatError(502, "invalid_response");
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
  const dialog = controls("Needs attention", '<div class="sheet-body" data-inbox><p role="status">Loading requests…</p></div>');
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
        const label = action.kind === "approval" ? "Approval required" : action.kind === "takeover" ? "Computer takeover needed" : "Your answer is needed";
        const reason = action.kind === "approval" ? action.parameters.name ?? action.toolName
          : action.kind === "takeover" ? action.parameters.reason : action.parameters.question;
        return `<li class="action-card"><h3>${h(label)} · ${h(botName)}</h3>
          ${title ? `<p>${h(title)}</p>` : ""}<p class="reading">${h(reason)}</p>
          <button type="button" data-cmd="inbox-task" data-id="${h(action.runId)}" data-action="${h(action.id)}"
            aria-label="${h(`Open task · ${title ?? `${botName} · ${label}`}`)}">Open task</button></li>`;
      }).join("")}</ul>` : '<p role="status">No pending requests.</p>');
      if (focused) (content.querySelector<HTMLButtonElement>(`[data-action="${CSS.escape(focused)}"]`) ??
        dialog.querySelector<HTMLButtonElement>("button[data-close]"))?.focus({ preventScroll: true });
      feed ??= observeEvents<ActionInboxEvent>("/api/actions/events", snapshot.eventCursor, refresh, (status, reconnected) => {
        if (!active()) return;
        if (status === "unavailable") feed = undefined;
        if (reconnected) void refresh();
      });
    } catch (error) {
      if (active() && request === generation) markup(content,
        `<p role="status">Could not load pending requests. ${h(errorMessage(error))}</p><button type="button" data-inbox-retry>Retry</button>`);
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
    case "refresh-delivery": if (current) return refreshDeliveryStatus(current); break;
    case "retry-delivery": {
      const pending = current?.deliveries.find((delivery) => delivery.id === id && delivery.status === "pending");
      if (current && pending) {
        const delivery = await api<ResultDelivery>(`${pathOf(pending.runId)}/deliveries/${segment(id)}/retry`, {});
        if (selection === current) await refreshDeliveryStatus(current);
        if (delivery.status === "pending") notice("Delivery is pending. Saved results are still available.");
      }
      break;
    }
    case "publish":
      try { await api(`/api/artifacts/${segment(id)}/publish`, {}); }
      finally { if (current && selection === current) await refreshDetail(current).catch(noticeError); }
      break;
    case "desktop":
      return openDesktop({ botId: id, name: button.dataset.name ?? "Bot", runId: button.dataset.run || undefined,
        actionId: button.dataset.action || undefined, expectedAttempt: button.dataset.attempt ? Number(button.dataset.attempt) : undefined,
      }, () => { if (current) void refreshDetail(current).catch(noticeError); });
  }
}

document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-cmd]") : null;
  if (!button || button.disabled) return;
  button.disabled = button.dataset.cmd !== "preview-artifact";
  void perform(button).catch(noticeError).finally(() => { button.disabled = false; });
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
