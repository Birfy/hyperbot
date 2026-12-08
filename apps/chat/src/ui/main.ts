import type { ActionInboxEvent, ActionInboxSnapshot, ActionRequest, Artifact, ArtifactReference, Bot, Conversation, ConversationPage, ConversationRunSnapshot, Group, GroupChatPage, GroupDispatch,
  GroupDeliveryEvent, GroupEvent, GroupMember, GroupMembershipEvent, GroupMessage, GroupRunContext, LocalUser, Message, MessageDispatch, MessageQuote, ResultDelivery, Run,
  RunSummary, ScheduleOccurrence, UsageReport, WebhookCreation } from "@hyperbot/contracts";
import { hostExecutionInputLimit } from "@hyperbot/contracts";
import { actionCard, artifactLink, artifactPreviewButton, artifactThumbnail, failure, failureStageName, openArtifactPreview,
  uploadAttachments } from "@hyperbot/local-app/actions";
import { desktopButton, openDesktop } from "@hyperbot/local-app/desktop";
import { reviewGmail } from "./gmail.js";
import { automations } from "./automation-settings.js";
import { botAvatarUrl, botSettings, connections, loadConnectorCatalog, resetConnectorCatalog } from "./settings.js";
import { addRunInstruction, clearSteeringSubmissions } from "./steering.js";
import { $, api, applyOutputChange, automationLabel, avatar, ChatError, choiceOptions, controls, errorMessage, formValues, h, isDone, labels, mergeRunPreview, notice, noticeError, observeEvents,
  PendingSubmissions, segment, submitted, time, type EventFeed } from "@hyperbot/local-app/view";
import type { RunEvent } from "@hyperbot/contracts";

type Overview = { user: LocalUser; features: string[]; bots: Bot[]; groups: Group[] };
type Selection = { kind: "bot" | "group"; id: string; conversationId?: string };
type Draft = { input: string; mentions: string[]; handoff: string; references: ArtifactReference[]; quote?: MessageQuote };
type PendingDelivery = Pick<ResultDelivery, "id" | "artifactId">;
type Thread = Selection & {
  name: string; conversations: Conversation[]; members: GroupMember[]; mentions: Set<string>; handoff: string;
  messages: Map<string, Message | GroupMessage>; runs: Map<string, Run>; specialists?: Map<string, RunSummary["subagents"]>; source: Map<string, string>;
  artifacts: Map<string, Artifact[]>; pendingDeliveries: Map<string, PendingDelivery[]>; refreshingRuns: Set<string>; before: string | null;
  retryableHandoffs: Set<string>;
  located?: GroupRunContext;
  references: Map<string, ArtifactReference>;
  upload?: AbortController;
  quote?: MessageQuote;
  events?: EventFeed; reload?: ReturnType<typeof setTimeout>; privateRefresh: number;
};

const root = $("#app");
const brand = '<div class="brand"><img class="brand-mark" src="/hyperbot-icon.png" width="34" height="34" alt=""><strong>Hyperbot</strong></div>';
let overview: Overview;
let thread: Thread | undefined;
let inbox: ActionRequest[] = [];
let inboxFeed: EventFeed | undefined;
let inboxRefresh: ReturnType<typeof setTimeout> | undefined;
let inboxVersion = 0;
let generation = 0;
const drafts = new Map<string, Draft>();
const workspaceHeaders = new WeakMap<HTMLElement, string>();
const pendingDispatches = new PendingSubmissions("hyperbot.pending-chat-dispatches");
const pendingBotCreations = new PendingSubmissions("hyperbot.pending-bot-creations");
const has = (feature: string) => overview.features.includes(feature);
const ownedBots = () => overview.bots.filter(({ shared }) => !shared);
const nameOf = (id: string) => thread?.members.find((member) => member.id === id)?.name
  ?? overview.bots.find((bot) => bot.id === id)?.name ?? "Bot";
const draftId = (current: Thread) => current.conversationId ?? current.id;
const handoffEndedEarly = (run?: Run) => !!run?.parentRunId && (run.state === "failed" || run.state === "interrupted");
const runAttempt = (run?: Pick<Run, "attempt">) => run?.attempt ?? 0;

function threadAvatar(current: Thread) {
  const image = current.kind === "bot" ? botAvatarUrl(overview.bots.find(({ id }) => id === current.id)) : undefined;
  return avatar(current.name, current.kind, image);
}

function memberAvatarUrl(current: Thread, id: string) {
  return current.members.some((member) => member.kind === "bot" && member.id === id && member.hasAvatar)
    ? `/api/groups/${segment(current.id)}/bots/${segment(id)}/avatar` : undefined;
}

function profileChanged(bot: Bot) {
  overview.bots = overview.bots.map((entry) => entry.id === bot.id ? bot : entry);
  drawNav();
  if (thread?.kind !== "bot" || thread.id !== bot.id) return;
  thread.name = bot.name;
  $(".workspace-name h1").textContent = bot.name;
  $(".workspace-name .avatar").outerHTML = threadAvatar(thread);
  $<HTMLTextAreaElement>("#message-text").placeholder = `Message ${bot.name}`;
  drawLog(thread);
}

function signIn() {
  resetConnectorCatalog();
  root.innerHTML = `<main class="sign-in"><section>${brand}
    <h1>Sign in to chat</h1><form id="sign-in"><label>Access key<input type="password" name="key" required autofocus autocomplete="current-password"></label>
    <button class="primary" type="submit">Continue</button></form></section></main>`;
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
    root.innerHTML = `<main class="sign-in"><section>${brand}
      <h1>Could not open chat</h1><p>${h(errorMessage(error))}</p><button data-cmd="reload" type="button">Retry</button></section></main>`;
    root.setAttribute("aria-busy", "false");
    return;
  }
  if (has("app-connections")) void loadConnectorCatalog().catch(() => {});
  root.innerHTML = `<div class="layout">
    <aside class="navigation" id="navigation" aria-label="Workspace navigation">
      <div class="nav-brand">${brand}
        <button class="icon-button drawer-close" type="button" aria-label="Close menu" data-cmd="navigation">×</button></div>
      <label class="nav-search"><span class="sr-only">Find a Bot or group</span>
        <input id="navigation-search" type="search" placeholder="Find a Bot or group" autocomplete="off"></label>
      <div class="nav-body" id="nav-items"></div>
      <div class="nav-utilities" id="nav-utilities"></div>
      <div class="profile"><div>${avatar(overview.user.name, "user")}<span>${h(overview.user.name)}</span></div>
        <button class="icon-button" type="button" aria-label="Sign out" data-cmd="sign-out">↪</button></div>
    </aside>
    <button type="button" class="nav-backdrop" data-cmd="navigation" aria-label="Close navigation" tabindex="-1"></button>
    <main id="workspace" aria-label="Chat"></main>
  </div>`;
  root.setAttribute("aria-busy", "false");
  const search = $<HTMLInputElement>("#navigation-search");
  search.oninput = filterNavigation;
  search.onkeydown = (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    const matches = document.querySelectorAll<HTMLButtonElement>('#nav-items button[data-cmd="select"]:not([hidden])');
    if (matches.length === 1) matches[0].click();
  };
  drawNav();
  const initial = selectionFromHash() ?? defaultSelection();
  if (initial) await select(initial);
  else emptyWorkspace();
  void startInbox();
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

function filterNavigation() {
  const query = $<HTMLInputElement>("#navigation-search").value.trim().toLocaleLowerCase();
  const sections = document.querySelectorAll<HTMLElement>("#nav-items section");
  let matches = 0;
  for (const section of sections) {
    let count = 0;
    for (const button of section.querySelectorAll<HTMLButtonElement>('button[data-cmd="select"]')) {
      const name = button.querySelector("[title]")?.getAttribute("title") ?? "";
      button.hidden = !!query && !name.toLocaleLowerCase().includes(query);
      if (!button.hidden) count++;
    }
    section.hidden = !!query && count === 0;
    matches += count;
  }
  $("#navigation-no-match").hidden = !query || matches > 0;
}

function setNavigationOpen(open: boolean, returnFocus = false) {
  $(".layout").classList.toggle("nav-open", open);
  $("#workspace").inert = open;
  const toggle = document.querySelector<HTMLButtonElement>(".mobile-nav");
  toggle?.setAttribute("aria-expanded", String(open));
  if (open) {
    const target = document.querySelector<HTMLElement>('#nav-items [aria-current="page"]');
    (target && !target.hidden ? target : $("#navigation-search")).focus({ preventScroll: true });
  } else if (returnFocus) toggle?.focus({ preventScroll: true });
}

function drawNav() {
  const focused = document.activeElement instanceof HTMLButtonElement && document.activeElement.closest("#navigation")
    ? { ...document.activeElement.dataset } : undefined;
  const collection = (items: Pick<Bot, "id" | "name" | "hasAvatar" | "profileVersion">[], kind: Selection["kind"]) => items.map((item) => `
    <button class="nav-item" type="button" data-cmd="select" data-kind="${kind}" data-id="${h(item.id)}"
        aria-current="${thread?.id === item.id ? "page" : "false"}">${avatar(item.name, kind, botAvatarUrl(item))}<span title="${h(item.name)}">${h(item.name)}</span></button>
  `).join("");
  $("#nav-items").innerHTML = `
    ${has("direct-runs") ? `<section><div class="nav-title"><h2>Bot</h2>
      <button class="icon-button" type="button" data-cmd="new-bot" aria-label="New Bot">+</button></div>${collection(overview.bots, "bot")}</section>` : ""}
    ${has("group-chat") ? `<section><div class="nav-title"><h2>Group chat</h2>
      <button class="icon-button" type="button" data-cmd="new-group" aria-label="New group">+</button></div>${collection(overview.groups, "group")}</section>` : ""}
    <p class="nav-no-match" id="navigation-no-match" role="status" hidden>No matching Bots or groups.</p>`;
  $("#nav-utilities").innerHTML = `
    <button class="nav-item utility" type="button" data-cmd="inbox"><span aria-hidden="true">◉</span><span>Needs attention</span>
      ${inbox.length ? `<span class="badge">${inbox.length}</span>` : ""}</button>
      ${has("schedules") || has("webhooks") || has("connector-triggers") ? `<button class="nav-item utility" data-cmd="automations" type="button"><span aria-hidden="true">◷</span>Automations</button>` : ""}
      ${has("model-usage") ? '<button class="nav-item utility" data-cmd="usage" type="button"><span aria-hidden="true">∑</span>Model usage</button>' : ""}
      ${has("connection-settings") || has("app-connections") ? `<button class="nav-item utility" data-cmd="connections" type="button"><span aria-hidden="true">⎋</span>Connected apps</button>` : ""}
    `;
  filterNavigation();
  if (focused?.cmd) {
    const replacement = [...document.querySelectorAll<HTMLButtonElement>("#navigation button[data-cmd]")]
      .find((button) => !button.hidden && button.dataset.cmd === focused.cmd && button.dataset.id === focused.id
        && button.dataset.kind === focused.kind);
    replacement?.focus({ preventScroll: true });
  }
}

function emptyWorkspace() {
  $("#workspace").innerHTML = `<header class="workspace-heading"><button class="icon-button mobile-nav" data-cmd="navigation" aria-label="Open navigation" aria-controls="navigation" aria-expanded="false">☰</button><h1>Chat</h1></header>
    <div class="empty"><h2>Start a conversation</h2>${has("direct-runs") ? '<button class="primary" type="button" data-cmd="new-bot">New Bot</button>' : ""}</div>`;
}

async function select(selection: Selection, history: "push" | "replace" = "replace") {
  const epoch = ++generation;
  if (thread) {
    thread.upload?.abort();
    thread.events?.close();
    clearTimeout(thread.reload);
    const field = document.querySelector<HTMLTextAreaElement>("#message-text");
    if (field && !field.disabled) {
      if (field.value || thread.references.size || thread.quote) saveDraft(thread, field.value);
      else drafts.delete(draftId(thread));
    }
  }
  const target = (selection.kind === "bot" ? overview.bots : overview.groups).find(({ id }) => id === selection.id);
  if (!target) return emptyWorkspace();
  const current: Thread = {
    ...selection, name: target.name, conversations: [], members: [], mentions: new Set(), handoff: "", before: null,
    messages: new Map(), runs: new Map(), source: new Map(), artifacts: new Map(), pendingDeliveries: new Map(),
    refreshingRuns: new Set(), retryableHandoffs: new Set(), references: new Map(), privateRefresh: 0,
  };
  thread = current;
  const mobileSelection = $(".layout").classList.contains("nav-open");
  setNavigationOpen(false);
  drawNav();
  drawWorkspace(current);
  if (mobileSelection) document.querySelector<HTMLButtonElement>(".mobile-nav")?.focus({ preventScroll: true });
  $("#chat-log").innerHTML = `<div class="empty">Loading conversation…</div>`;
  try {
    if (current.kind === "bot") {
      const path = `/api/bots/${segment(current.id)}/conversations`;
      current.conversations = await api(path);
      if (epoch !== generation) return;
      const exact = current.conversations.find(({ id }) => id === current.conversationId);
      if (current.conversationId && !exact) throw new ChatError(404, "conversation_not_found");
      const existing = exact ?? current.conversations[0];
      const conversation = existing ?? await api<Conversation>(path, { reuseExisting: true });
      if (epoch !== generation) return;
      if (!existing) current.conversations = [conversation];
      current.conversationId = conversation.id;
      applyHistory(current, history);
      $<HTMLTextAreaElement>("#message-text").value = draftText(current);
      drawReferences(current);
      const cursor = await refreshPrivate(current, true);
      if (thread === current) subscribe(current, `/api/conversations/${segment(conversation.id)}/events`, cursor);
    } else {
      const path = `/api/groups/${segment(current.id)}`;
      const page = await api<GroupChatPage>(`${path}/chat`);
      const members = await api<GroupMember[]>(`${path}/members`);
      if (epoch !== generation) return;
      current.members = members;
      loadPage(current, page);
      applyHistory(current, history);
      $<HTMLTextAreaElement>("#message-text").value = draftText(current);
      pruneMentions(current);
      drawHeader(current);
      drawMentions(current);
      drawLog(current);
      const runs = Array.from(current.runs.values());
      void refreshArtifacts(current, [...new Set([...runs.slice(-8).map(({ id }) => id), ...current.pendingDeliveries.keys()])]);
      for (const run of runs.slice(0, -8)) {
        if (handoffEndedEarly(run)) void refreshGroupRun(current, run.id);
      }
      subscribe(current, `${path}/events`, page.eventCursor);
    }
    if (thread === current) {
      $<HTMLTextAreaElement>("#message-text").disabled = false;
      updateSendButton(current);
      const attach = document.querySelector<HTMLButtonElement>("#attach-files");
      if (attach) attach.disabled = false;
    }
  } catch (error) {
    if (thread === current) {
      $("#chat-log").innerHTML = `<div class="empty"><p>${h(errorMessage(error))}</p>
        <button data-cmd="refresh-thread" type="button">Retry</button></div>`;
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
    <button class="icon-button mobile-nav" type="button" data-cmd="navigation" aria-label="Open navigation" aria-controls="navigation" aria-expanded="false">☰</button>
    ${threadAvatar(current)}<div class="workspace-title"><h1 title="${h(current.name)}">${h(current.name)}</h1><span id="connection-state" class="muted" data-status="reconnecting">Connecting</span></div></div>
    <div id="workspace-controls" class="actions"></div></header>
    <div id="chat-log" class="chat-log" aria-label="Chat history"></div>
    <footer class="composer-wrap"><form id="composer" class="composer">
      <div id="composer-quote" class="composer-quote" hidden></div>
      <textarea name="input" id="message-text" rows="2" disabled maxlength="${hostExecutionInputLimit}" aria-label="Message" placeholder="${current.kind === "bot" ? "Message " + h(current.name) : "Message the group"}"></textarea>
      <div id="composer-files" class="actions" hidden></div>
      <div class="composer-actions"><div class="actions"><div id="mention-controls"></div>
        ${has("artifact-uploads") ? `<input id="attachment-picker" type="file" multiple hidden>
          <button id="attach-files" type="button" disabled>Attach files</button>` : ""}</div>
        <button class="primary" id="send-message" type="submit" disabled>Send <span aria-hidden="true">↑</span></button>
      </div></form></footer>`;
  drawHeader(current);
  const composer = $<HTMLFormElement>("#composer");
  const input = $<HTMLTextAreaElement>("#message-text");
  async function runComposerOperation(operation: () => Promise<void>) {
    if (composer.getAttribute("aria-busy") === "true") return;
    composer.setAttribute("aria-busy", "true");
    updateSendButton(current);
    try { await operation(); }
    catch (error) { if (thread === current) noticeError(error); }
    finally {
      composer.removeAttribute("aria-busy");
      updateSendButton(current);
    }
  }
  composer.onsubmit = (event) => {
    event.preventDefault();
    if (!$<HTMLButtonElement>("#send-message", composer).disabled) void runComposerOperation(() => send(current));
  };
  input.oninput = () => updateSendButton(current);
  const picker = composer.querySelector<HTMLInputElement>("#attachment-picker");
  if (picker) {
    const button = $<HTMLButtonElement>("#attach-files", composer);
    const addFiles = (files: File[]) => {
      if (!files.length || button.disabled) return;
      void runComposerOperation(async () => {
        const upload = current.upload = new AbortController();
        button.disabled = true;
        button.textContent = "Uploading…";
        try {
          await uploadAttachments(files, current.references.size, (file) => {
            current.references.set(file.id, file);
            if (thread === current) drawReferences(current);
            saveDraft(current, input.value);
          }, { groupId: current.kind === "group" ? current.id : undefined, signal: upload.signal });
        } catch (error) {
          if (!upload.signal.aborted) throw error;
        } finally {
          current.upload = undefined;
          button.disabled = false;
          button.textContent = "Attach files";
        }
      });
    };
    button.onclick = () => picker.click();
    picker.onchange = () => {
      const files = Array.from(picker.files ?? []);
      picker.value = "";
      addFiles(files);
    };
    composer.ondragover = (event) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    composer.ondrop = (event) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      addFiles(files);
    };
    input.onpaste = (event) => addFiles(Array.from(event.clipboardData?.files ?? []));
  }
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
  const shared = overview.bots.find(({ id }) => id === current.id)?.shared;
  const history = current.conversations.length > 1 ? current.conversations.map(({ id, preview }, index) => {
    const title = preview?.trim() || `Conversation ${current.conversations.length - index}`;
    const label = title.length > 54 ? title.slice(0, 54).toWellFormed() + "…" : title;
    return `<option value="${h(id)}" ${id === current.conversationId ? "selected" : ""}>${h(label)}</option>`;
  }).join("") : "";
  const markup = current.kind === "group"
    ? `<button type="button" data-cmd="group-files">Group files</button>
      <button type="button" data-cmd="members">Members${current.members.length ? ` · ${current.members.length}` : ""}</button>`
    : `${history ? `<select id="conversation-picker" aria-label="Private chat history">${history}</select>` : ""}
      <button type="button" data-cmd="new-conversation"${current.conversationId ? "" : " disabled"}>New conversation</button>
      ${!shared && has("bot-computer") ? desktopButton(current.id, current.name) : ""}
      ${shared ? '<span class="status">Shared Bot</span>' : '<button type="button" data-cmd="bot-settings">Settings</button>'}`;
  if (workspaceHeaders.get(node) === markup) return;
  workspaceHeaders.set(node, markup);
  node.innerHTML = markup;
  const picker = node.querySelector<HTMLSelectElement>("#conversation-picker");
  if (picker) picker.onchange = () => void select({ kind: "bot", id: current.id, conversationId: picker.value }, "push");
}

function drawMentions(current: Thread) {
  const node = $("#mention-controls");
  drawReferences(current);
  if (current.kind !== "group") return;
  const items = current.members.filter(({ kind }) => kind === "bot");
  if (!items.length) { node.innerHTML = ""; return; }
  const wasOpen = node.querySelector<HTMLDetailsElement>("details")?.open;
  const currentItems = items.filter(({ id }) => current.mentions.has(id));
  const canHandoff = has("bot-handoff") && currentItems.length === 1 && items.length > 1;
  node.innerHTML = `<details id="mentions" ${wasOpen ? "open" : ""}><summary>@ Mentions${currentItems.length ? ` · ${currentItems.length}` : ""}</summary>
    <fieldset class="mention-list"><legend>Choose bots to respond</legend>${items.map((item) =>
      `<label><input type="checkbox" value="${h(item.id)}" ${current.mentions.has(item.id) ? "checked" : ""}> ${h(item.name)}</label>`).join("")}
    <button type="button" data-cmd="done-mentions">Done</button></fieldset></details>
    ${canHandoff ? `<label class="handoff-select">Handoff Bot <select id="handoff"><option value="">None</option>${choiceOptions(items
      .filter(({ id }) => !current.mentions.has(id)))}</select></label>` : ""}
    ${currentItems.length ? `<span class="mention-preview">${currentItems.map(({ name }) => `@${h(name)}`).join(" ")}</span>` : ""}`;
  for (const box of node.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
    box.onchange = () => {
      if (box.checked && current.mentions.size >= 8) { box.checked = false; notice("A message can mention up to 8 bots."); return; }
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

function updateSendButton(current: Thread) {
  if (thread !== current) return;
  const composer = $<HTMLFormElement>("#composer");
  const field = $<HTMLTextAreaElement>("#message-text", composer);
  $<HTMLButtonElement>("#send-message", composer).disabled = field.disabled
    || composer.getAttribute("aria-busy") === "true" || (!field.value.trim() && !current.references.size);
}

function drawReferences(current: Thread) {
  const preview = $("#composer-quote");
  preview.hidden = !current.quote;
  preview.innerHTML = current.quote ? `<div class="quote">${quoteText(current.quote)}</div>
    <button class="icon-button" type="button" data-cmd="remove-quote" aria-label="Remove quote">×</button>` : "";
  const list = $("#composer-files");
  list.hidden = !current.references.size;
  list.innerHTML = [...current.references.values()].map((file) => `<button type="button" data-cmd="remove-file-reference"
    data-id="${h(file.id)}" aria-label="Remove reference ${h(file.name)}">${h(file.name)} ×</button>`).join("");
  updateSendButton(current);
}

function saveDraft(current: Thread, input: string) {
  drafts.set(draftId(current), { input, mentions: [...current.mentions], handoff: current.handoff,
    references: [...current.references.values()], quote: current.quote });
}

function draftText(current: Thread) {
  const draft = drafts.get(draftId(current));
  if (!draft) return "";
  const { input, mentions, handoff, references, quote } = draft;
  current.mentions = new Set(mentions);
  current.handoff = has("bot-handoff") ? handoff : "";
  current.references = new Map(references.map((file) => [file.id, file]));
  current.quote = quote;
  return input;
}

async function send(current: Thread) {
  const field = $<HTMLTextAreaElement>("#message-text");
  const input = field.value.trim();
  if ((!input && !current.references.size) || current !== thread) return;
  saveDraft(current, input);
  const replyToMessageId = current.quote?.messageId;
  const artifactIds = [...current.references.keys()];
  const mentionedBotIds = [...current.mentions];
  const handoffBotId = current.handoff || undefined;
  const steerIfActive = has("run-steering");
  const pending = await pendingDispatches.prepare([overview.user.id, draftId(current), input,
    [...mentionedBotIds].sort(), handoffBotId, replyToMessageId, [...artifactIds].sort()]);
  if (current !== thread) return;
  const { key } = pending;
  if (current.kind === "bot" && current.conversationId) {
    const path = `/api/conversations/${segment(current.conversationId)}`;
    if (has("message-quotes")) {
      const { message, runs, steering } = await api<MessageDispatch>(`${path}/dispatch`, { input, key, replyToMessageId, artifactIds, steerIfActive });
      loadDispatch(current, message, runs);
      if (steering) notice("Added to the current task.");
    } else {
      const run = await api<Run>(`${path}/messages`, { input, key });
      if (!current.runs.has(run.id)) current.runs.set(run.id, run);
    }
  } else if (current.kind === "group") {
    const { message, runs, steering } = await api<GroupDispatch>(`/api/groups/${segment(current.id)}/messages`, {
      input, key, mentionedBotIds, handoffBotId,
      artifactIds, replyToMessageId, steerIfActive,
    });
    loadDispatch(current, message, runs);
    if (steering) notice("Added to the current task.");
    current.mentions.clear();
    current.handoff = "";
  }
  pendingDispatches.complete(pending);
  for (const id of artifactIds) current.references.delete(id);
  if (current.quote?.messageId === replyToMessageId) current.quote = undefined;
  const keyForDraft = draftId(current);
  if (current === thread) {
    if (field.value.trim() === input) field.value = "";
    if (field.value || current.references.size || current.quote) saveDraft(current, field.value);
    else drafts.delete(keyForDraft);
    drawReferences(current);
    drawMentions(current);
    drawLog(current, true);
    field.focus();
  } else {
    const draft = drafts.get(keyForDraft);
    if (!draft) return;
    const remaining = {
      ...draft,
      input: draft.input.trim() === input ? "" : draft.input,
      references: draft.references.filter(({ id }) => !artifactIds.includes(id)),
      quote: draft.quote?.messageId === replyToMessageId ? undefined : draft.quote,
    };
    if (remaining.input || remaining.references.length || remaining.quote) drafts.set(keyForDraft, remaining);
    else drafts.delete(keyForDraft);
  }
}

function loadDispatch(current: Thread, message: Message | GroupMessage, runs: Run[]) {
  current.messages.set(message.id, message);
  for (const run of runs) {
    if (!current.runs.has(run.id)) current.runs.set(run.id, run);
    current.source.set(run.id, message.id);
  }
}

function loadPage(current: Thread, page: GroupChatPage | ConversationPage, prepend = false) {
  const first = current.messages.keys().next().value;
  if (prepend) current.messages = new Map([...page.messages.map((message) => [message.id, message] as const), ...current.messages]);
  else for (const message of page.messages) current.messages.set(message.id, message);
  for (const { sourceMessageId, run } of page.runs) {
    if (!current.runs.has(run.id)) current.runs.set(run.id, run);
    current.source.set(run.id, sourceMessageId);
  }
  if ("pendingDeliveries" in page && page.pendingDeliveries?.length) {
    const replies = new Set([...current.messages.values()].map(({ runId }) => runId));
    const publishedFiles = new Set([...current.messages.values()].flatMap(({ artifacts }) => artifacts ?? []).map(({ id }) => id));
    for (const delivery of page.pendingDeliveries) {
      const { runId, artifactId } = delivery;
      if (artifactId ? publishedFiles.has(artifactId) || current.artifacts.get(runId)?.some(({ id, published }) => id === artifactId && published)
        : replies.has(runId)) continue;
      rememberPendingDelivery(current, runId, delivery);
    }
  }
  if (prepend || first === undefined || first === page.messages[0]?.id) current.before = page.before;
}

async function refreshPrivate(current: Thread, includeEventCursor = false) {
  if (!current.conversationId) return;
  const request = ++current.privateRefresh;
  const path = `/api/conversations/${segment(current.conversationId)}`;
  const snapshot = includeEventCursor && has("conversation-run-snapshot")
    ? await api<ConversationRunSnapshot>(`${path}/runs?includeEventCursor=1`) : undefined;
  // The message view must be read at or after the run watermark.
  const [runs, messages] = await Promise.all([
    snapshot?.runs ?? api<Run[]>(`${path}/runs`),
    has("message-quotes") ? api<ConversationPage>(`${path}/chat`) : undefined,
  ]);
  if (thread !== current || request !== current.privateRefresh) return;
  const existing = current.runs;
  current.runs = new Map(runs.map((run) => [run.id, mergeRunPreview(run, existing.get(run.id))]));
  for (const [id, run] of existing) if (!current.runs.has(id)) current.runs.set(id, run);
  if (messages) loadPage(current, messages);
  for (const run of runs.filter(r => r.state === "waiting_child")) {
    void api<RunSummary>(`/api/runs/${segment(run.id)}/summary`).then(summary => {
      if (thread !== current || request !== current.privateRefresh || !summary.subagents?.length) return;
      (current.specialists ??= new Map()).set(run.id, summary.subagents);
      drawLog(current);
    }).catch(() => { /* The next private snapshot will retry. */ });
  }
  drawHeader(current);
  drawLog(current);
  void refreshArtifacts(current, runs.filter(({ state }) => isDone(state) || state === "waiting_user").slice(-8).map(({ id }) => id));
  return snapshot?.eventCursor;
}

function pruneMentions(current: Thread) {
  const bots = new Set(current.members.filter(({ kind }) => kind === "bot").map(({ id }) => id));
  for (const id of current.mentions) if (!bots.has(id)) current.mentions.delete(id);
  if (current.mentions.size !== 1 || !bots.has(current.handoff)) current.handoff = "";
}

function subscribe(current: Thread, path: string, cursor = 0) {
  let memberRefresh = 0;
  async function refreshMembers() {
    const request = ++memberRefresh;
    try {
      const members = await api<GroupMember[]>(`/api/groups/${segment(current.id)}/members`);
      if (thread !== current || request !== memberRefresh) return;
      current.members = members;
      pruneMentions(current);
      drawHeader(current);
      drawMentions(current);
    } catch { /* Reconnection or reopening the group can refresh the roster. */ }
  }
  function reload() {
    if (current.reload) return;
    current.reload = setTimeout(() => {
      current.reload = undefined;
      if (thread !== current) return;
      if (current.kind === "bot") void refreshPrivate(current).catch((error: unknown) => {
        if (!(error instanceof ChatError) || error.code !== "network_offline") noticeError(error);
      });
      else drawLog(current);
      if (!inboxFeed) void refreshInbox();
    }, 55);
  }
  current.events = observeEvents<GroupEvent | GroupMembershipEvent | GroupDeliveryEvent | RunEvent>(path, cursor, (event) => {
    if (thread !== current) return;
    if (event.type === "group.members.changed") {
      void refreshMembers();
      return;
    }
    if (event.type === "group.run.delivery_changed") {
      const { runId, delivery } = event;
      const { artifactId } = delivery;
      if (delivery.status === "published") {
        removePendingDelivery(current, runId, artifactId);
      } else if (current.source.has(runId) && !hasPublishedDelivery(current, runId, artifactId)) {
        rememberPendingDelivery(current, runId, delivery);
        if (!artifactId && !current.runs.get(runId)?.output) void refreshGroupRun(current, runId);
        if (artifactId && !current.artifacts.get(runId)?.some(({ id }) => id === artifactId)) {
          void refreshArtifacts(current, [runId]);
        }
      }
      reload();
      return;
    }
    if (event.type === "run.output_changed" || event.type === "group.run.output_changed") {
      const run = current.runs.get(event.runId);
      if (event.type === "group.run.output_changed" && event.attempt !== undefined && event.attempt < runAttempt(run)) return;
      const next = run && applyOutputChange(run, event.change);
      if (next) {
        if (next !== run) {
          current.runs.set(next.id, next);
          updateOutputPreview(current, next);
        }
        return;
      }
      if (event.type === "group.run.output_changed") {
        if (run) void refreshGroupRun(current, run.id);
        return;
      }
    } else if ("groupId" in event) applyGroupEvent(current, event);
    reload();
  }, (status, reconnected) => {
    if (thread !== current) return;
    const captions = { connected: "Connected", reconnecting: "Reconnecting…", offline: "Disconnected", unavailable: "Conversation temporarily unavailable" };
    const indicator = $("#connection-state");
    indicator.textContent = captions[status];
    indicator.dataset.status = status;
    if (reconnected) {
      reload();
      if (current.kind === "group") {
        void api<GroupChatPage>(`/api/groups/${segment(current.id)}/chat`).then((page) => {
          if (thread !== current) return;
          loadPage(current, page);
          drawLog(current);
        }).catch(() => {});
        const recent = [...current.runs.keys()].slice(-8);
        void refreshArtifacts(current, recent);
        void refreshMembers();
      }
    }
  });
}

async function refreshGroupRun(current: Thread, id: string) {
  if (current.refreshingRuns.has(id)) return;
  current.refreshingRuns.add(id);
  const previous = current.runs.get(id);
  const path = `/api/runs/${segment(id)}`;
  try {
    const summary = handoffEndedEarly(previous) && has("handoff-retry")
      ? await api<RunSummary>(path + "/summary") : undefined;
    const snapshot = summary?.run ?? await api<Run>(path);
    if (thread !== current) return;
    const latest = current.runs.get(id);
    const attempt = runAttempt(snapshot);
    const latestAttempt = runAttempt(latest);
    if (attempt < latestAttempt) return;
    if (attempt === latestAttempt && latest?.state !== previous?.state && snapshot.state !== latest?.state) return;
    if (summary && (summary.canRetryHandoff ?? (snapshot.state === "failed" && summary.canManage && !summary.delegated))) {
      current.retryableHandoffs.add(id);
    } else current.retryableHandoffs.delete(id);
    current.runs.set(id, mergeRunPreview(snapshot, latest));
    drawLog(current);
  } catch { /* A later event or reopening the group can refresh the snapshot. */ }
  finally {
    current.refreshingRuns.delete(id);
    const latest = current.runs.get(id);
    if (thread === current && handoffEndedEarly(latest)
      && (previous?.state !== latest?.state || runAttempt(previous) !== runAttempt(latest))) {
      void refreshGroupRun(current, id);
    }
  }
}

function applyGroupEvent(current: Thread, event: Exclude<GroupEvent, { type: "group.run.output_changed" }>) {
  if (event.type === "group.message.created") {
    current.messages.set(event.message.id, event.message);
    if (event.message.runId) removePendingDelivery(current, event.message.runId, null);
  }
  else if (event.type === "group.artifact.published") {
    const { runId, id } = event.artifact;
    if (!runId) return;
    const artifacts = current.artifacts.get(runId) ?? [];
    current.artifacts.set(runId, [...artifacts.filter((file) => file.id !== id), event.artifact]);
    removePendingDelivery(current, runId, id);
  } else {
    const { run } = event;
    const old = current.runs.get(run.id);
    const attempt = run.attempt ?? runAttempt(old);
    if (attempt < runAttempt(old)) return;
    const restarting = attempt > runAttempt(old);
    if (old?.state !== run.state || restarting) current.retryableHandoffs.delete(run.id);
    current.runs.set(run.id, {
      conversationId: null, groupId: current.id, input: current.messages.get(event.sourceMessageId)?.text ?? "",
      output: null, error: null, ...old, ...run, attempt,
      ...(restarting ? { output: null, outputPreview: null } : {}),
      ...(isDone(run.state) ? {} : { error: null }),
    });
    current.source.set(run.id, event.sourceMessageId);
    if (isDone(run.state) || run.state === "waiting_user" || run.state === "waiting_child") {
      void refreshArtifacts(current, [run.id]);
      if (isDone(run.state) && run.state !== "succeeded") void refreshGroupRun(current, run.id);
    }
  }
}

function rememberPendingDelivery(current: Thread, runId: string, delivery: PendingDelivery) {
  const pending = current.pendingDeliveries.get(runId) ?? [];
  if (!pending.some(({ id }) => id === delivery.id)) current.pendingDeliveries.set(runId, [...pending, delivery]);
}

function hasPublishedDelivery(current: Thread, runId: string, artifactId: string | null) {
  if (!artifactId) return Array.from(current.messages.values()).some((message) => message.runId === runId);
  return !!current.artifacts.get(runId)?.some(({ id, published }) => id === artifactId && published)
    || Array.from(current.messages.values()).some(({ artifacts }) => artifacts?.some(({ id }) => id === artifactId));
}

function removePendingDelivery(current: Thread, runId: string, artifactId: string | null) {
  const remaining = current.pendingDeliveries.get(runId)?.filter((delivery) => delivery.artifactId !== artifactId);
  if (remaining?.length) current.pendingDeliveries.set(runId, remaining);
  else current.pendingDeliveries.delete(runId);
}

async function refreshArtifacts(current: Thread, ids: string[], { requireFiles = false } = {}) {
  await Promise.all(ids.map(async (id) => {
    const path = `/api/runs/${segment(id)}`;
    const run = current.runs.get(id);
    const source = threadMessage(current, current.source.get(id) ?? "");
    const previousDeliveries = current.pendingDeliveries.get(id);
    const canReadReceipts = current.kind === "group" && has("result-delivery")
      && source?.authorKind === "user" && source.authorId === overview.user.id;
    const shouldCheckReply = canReadReceipts && run?.state === "succeeded" && !run.childRunId
      && !Array.from(current.messages.values()).some(({ runId }) => runId === id);
    const files = api<Artifact[]>(`${path}/artifacts`).catch((error: unknown) => {
      if (requireFiles) throw error;
      return undefined;
    });
    const [artifacts, deliveries] = await Promise.all([
      files,
      canReadReceipts ? files.then((items) =>
        shouldCheckReply || (items ?? current.artifacts.get(id))?.some(({ published }) => !published)
          ? api<ResultDelivery[]>(`${path}/deliveries`).catch(() => undefined) : undefined) : undefined,
      current.kind === "group" && handoffEndedEarly(run) ? refreshGroupRun(current, id) : undefined,
    ]);
    if (artifacts) {
      const published = new Set(current.artifacts.get(id)?.filter((file) => file.published).map((file) => file.id));
      current.artifacts.set(id, artifacts.map((file) => published.has(file.id) ? { ...file, published: true } : file));
    }
    if (deliveries && current.pendingDeliveries.get(id) === previousDeliveries) {
      const pending = deliveries.filter(({ artifactId, status }) => status === "pending" && !hasPublishedDelivery(current, id, artifactId));
      if (pending.length) current.pendingDeliveries.set(id, pending);
      else current.pendingDeliveries.delete(id);
      if (!current.runs.get(id)?.output && pending.some(({ artifactId }) => artifactId === null)) void refreshGroupRun(current, id);
    }
  }));
  if (thread === current) drawLog(current);
}

function updateInbox(items: ActionRequest[]) {
  inbox = items;
  if (!document.querySelector("#nav-items")) return;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("#nav-items button") : null;
  const cmd = focused?.dataset.cmd;
  const id = focused?.dataset.id;
  drawNav();
  if (cmd) [...document.querySelectorAll<HTMLElement>("#nav-items button")].find((button) =>
    button.dataset.cmd === cmd && button.dataset.id === id)?.focus({ preventScroll: true });
  if (thread) drawLog(thread);
  const openInbox = document.querySelector<HTMLElement>("#sheet[open] #inbox-items");
  if (openInbox) drawInbox(openInbox);
}

async function refreshInbox({ requireSnapshot = false } = {}) {
  const version = ++inboxVersion;
  try {
    const items = await api<ActionRequest[]>("/api/actions");
    if (version === inboxVersion) updateInbox(items);
  } catch (error) {
    if (requireSnapshot) throw error;
    // The next event or opening the inbox retries the snapshot.
  }
}

async function startInbox() {
  const navigation = document.querySelector("#nav-items");
  const version = ++inboxVersion;
  inboxFeed?.close();
  inboxFeed = undefined;
  if (!has("action-inbox-events")) return refreshInbox();
  const snapshot = await api<ActionInboxSnapshot>("/api/actions/inbox").catch(() => undefined);
  if (navigation !== document.querySelector("#nav-items")) return;
  if (snapshot && version === inboxVersion) updateInbox(snapshot.items);
  const refresh = () => {
    if (inboxRefresh) return;
    inboxRefresh = setTimeout(() => {
      inboxRefresh = undefined;
      void refreshInbox();
    }, 55);
  };
  inboxFeed = observeEvents<ActionInboxEvent>("/api/actions/events", snapshot?.eventCursor ?? 0, refresh, (status) => {
    if (status === "connected") refresh();
    if (status === "unavailable") {
      inboxFeed = undefined;
      inboxVersion++;
      updateInbox([]);
    }
  });
}

function runCard(current: Thread, run: Run, owned: boolean, replyFiles: readonly ArtifactReference[] = []) {
  const waiting = current.kind === "bot" && run.state === "waiting_child";
  const progress = waiting ? current.specialists?.get(run.id)?.map(s => `${s.name} (${s.role}) · ${labels[s.state]}`).join(" · ") : "";
  const stage = run.teamProgress ? "Team" : run.parentRunId ? "Handoff" : run.childRunId ? "Started handoff" : "";
  const action = inbox.filter(({ runId }) => runId === run.id);
  const artifacts = (current.artifacts.get(run.id) ?? []).filter((file) => !replyFiles.some(({ id }) => id === file.id));
  const pending = owned ? current.pendingDeliveries.get(run.id) ?? [] : [];
  if (current.kind === "bot" && run.state === "succeeded" && !artifacts.length) return "";
  return `<section class="run-card" data-run-id="${h(run.id)}"><div class="run-header">
    <span class="run-stage">${h(current.kind === "group" ? nameOf(run.botId) : progress ?? "")}${stage ? ` <span class="muted">· ${stage}</span>` : ""}</span>
    <span class="status" data-state="${h(run.state)}">${h(waiting ? "Waiting for specialist" : labels[run.state])}</span>
    <div class="actions">
      ${current.kind === "group" && has("bot-computer") && overview.bots.some(({ id, shared }) => id === run.botId && !shared)
        ? desktopButton(run.botId, nameOf(run.botId), run.id, undefined, runAttempt(run)) : ""}
      ${owned && has("run-steering") && (waiting || ["running", "waiting_user", "waiting_computer"].includes(run.state))
        ? `<button type="button" data-cmd="steer" data-id="${h(run.id)}">Add instruction</button>` : ""}
      ${owned && !isDone(run.state) ? `<button type="button" data-cmd="cancel" data-id="${h(run.id)}" data-attempt="${runAttempt(run)}">Stop task</button>` : ""}
      ${owned && handoffEndedEarly(run) && current.retryableHandoffs.has(run.id)
        ? `<button type="button" data-cmd="retry-handoff" data-id="${h(run.id)}" data-attempt="${h(run.attempt ?? 0)}">Retry handoff</button>` : ""}
      ${current.kind === "group" ? `<button type="button" data-cmd="artifacts" data-id="${h(run.id)}">Files</button>` : ""}
    </div></div>
    ${run.teamProgress ? `<p class="muted" data-team-progress>${run.teamProgress.completed} of ${run.teamProgress.total} drafts ready${run.teamProgress.unavailable ? ` · ${run.teamProgress.unavailable} unavailable` : ""}</p>` : ""}
    ${current.kind === "group" ? outputPreview(run) : ""}
    ${run.output && pending.some(({ artifactId }) => artifactId === null)
      ? `<p class="message-text" data-pending-reply>${h(run.output)}</p>` : ""}
    ${pending.map(({ id, artifactId }) => {
      const file = artifacts.find((item) => item.id === artifactId);
      const label = artifactId ? file?.name ?? "Group file" : "Group reply";
      return `<div class="actions"><span class="muted">${h(label)} · pending delivery</span>
        <button type="button" data-cmd="retry-delivery" data-id="${h(id)}" data-run="${h(run.id)}"
          ${artifactId ? `aria-label="${h(`Retry delivery ${label}`)}"` : ""}>Retry delivery</button></div>`;
    }).join("")}
    ${run.error && run.state !== "cancelled" ? `<p class="muted">${h(failure(run.error))}</p>` : ""}
    ${action.map((item) => actionCard(item, nameOf(item.botId), { reviewGmail: true })).join("")}
    ${artifacts.map((item) => current.kind === "bot" ? fileLink(item, has("run-input-artifacts"))
      : artifactLink(item, { canPublish: owned && !pending.some(({ artifactId }) => artifactId === item.id),
        canPreview: has("artifact-preview") })).join("")}</section>`;
}

function outputPreview(run: Run, botName?: string) {
  return `<div data-stream-preview="${h(run.id)}"${run.outputPreview ? "" : " hidden"}>
    ${botName ? `<div class="byline">${h(botName)}</div>` : ""}
    <div class="message-text" data-stream-output>${h(run.outputPreview ?? "")}</div></div>`;
}

function updateOutputPreview(current: Thread, run: Run) {
  const log = $("#chat-log");
  const previews = log.querySelectorAll<HTMLElement>(`[data-stream-preview="${CSS.escape(run.id)}"]`);
  if (!previews.length) return drawLog(current);
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  for (const preview of previews) {
    const text = preview.querySelector<HTMLElement>("[data-stream-output]");
    if (text) text.textContent = run.outputPreview ?? "";
    preview.hidden = !run.outputPreview;
  }
  if (nearBottom) log.scrollTop = log.scrollHeight;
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
  const recent = current.kind === "bot" ? renderPrivate(current) : renderGroup(current);
  const located = current.located ? [current.located.source, current.located.reply]
    .filter((message): message is GroupMessage => !!message && !current.messages.has(message.id)) : [];
  const context = located.length ? `<section aria-label="Earlier task message">
    <div class="actions"><span class="muted">Found an earlier task message</span>
      <button type="button" data-cmd="clear-located">Back to latest messages</button></div>
    ${renderGroup(current, located)}</section>` : "";
  log.innerHTML = `<div class="log-inner">${context}${current.before ? '<button class="older" type="button" data-cmd="older">Load earlier messages</button>' : ""}
    ${recent || `<div class="empty">${threadAvatar(current)}<h2>${h(current.name)}</h2>
      <p>${current.kind === "group" ? "Send a message or mention a Bot." : "Send a message to start the conversation."}</p></div>`}</div>`;
  if (forceScroll || nearBottom || oldHeight === 0) log.scrollTop = log.scrollHeight;
  else log.scrollTop = oldTop;
  if (focusKey?.cmd) [...log.querySelectorAll<HTMLButtonElement>("button[data-cmd]")]
    .find((button) => Object.entries(focusKey).every(([key, value]) => button.dataset[key] === value))?.focus({ preventScroll: true });
  else if (focused?.dataset.messageId) messageElement(focused.dataset.messageId)?.focus({ preventScroll: true });
  else if (focused?.dataset.runAnchor) runAnchor(focused.dataset.runAnchor)?.focus({ preventScroll: true });
}

function quoteText({ authorName, text }: MessageQuote) {
  const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 160).toWellFormed();
  return `<strong>${h(authorName)}</strong><span>${h(excerpt || "File message")}${text.length > 160 ? "…" : ""}</span>`;
}

function renderQuote(current: Thread, quote?: MessageQuote) {
  if (!quote) return "";
  const content = quoteText(quote);
  return threadMessage(current, quote.messageId)
    ? `<button class="quote" type="button" data-cmd="jump-to-quote" data-id="${h(quote.messageId)}"
      aria-label="Go to quoted message">${content}</button>`
    : `<blockquote class="quote">${content}</blockquote>`;
}

function quoteAction(message?: Message | GroupMessage) {
  return message && has("message-quotes") ? `<button class="quote-action" type="button" data-cmd="quote-message"
    data-id="${h(message.id)}">Quote message</button>` : "";
}

function messageAnchor(message?: Message | GroupMessage) {
  return message ? `data-message-id="${h(message.id)}" tabindex="-1"` : "";
}

function threadMessage(current: Thread, id: string) {
  return current.messages.get(id) ?? [current.located?.source, current.located?.reply].find((message) => message?.id === id);
}

function messageElement(id: string) {
  return $("#chat-log").querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
}

function runAnchor(id: string) {
  return $("#chat-log").querySelector<HTMLElement>(`[data-run-anchor="${CSS.escape(id)}"]`);
}

function renderPrivate(current: Thread) {
  const replies = new Map([...current.messages.values()].filter(({ runId }) => runId).map((message) => [message.runId, message]));
  const sources = new Set(current.source.values());
  const updates = new Map<string, (Message | GroupMessage)[]>();
  for (const message of current.messages.values()) {
    if (message.authorKind !== "user" || !message.replyTo || sources.has(message.id)) continue;
    const origin = message.replyTo.messageId;
    updates.set(origin, [...(updates.get(origin) ?? []), message]);
  }
  return [...current.runs.values()].map((run) => {
    const source = current.messages.get(current.source.get(run.id) ?? "");
    const reply = replies.get(run.id);
    const replyFiles = reply?.artifacts ?? [];
    const instructions = (source && updates.get(source.id)) ?? [];
    return `<article class="turn" data-run-anchor="${h(run.id)}" tabindex="-1">
      <div class="line own"><div class="message-content" ${messageAnchor(source)}>
        ${run.triggerSource ? `<div class="byline">${h(automationLabel(run))}</div>` : ""}
        ${renderQuote(current, source?.replyTo)}
        <div class="message-text">${h(run.input)}</div>
        ${source?.artifacts?.map((file) => fileLink(file, has("run-input-artifacts"))).join("") ?? ""}${quoteAction(source)}</div></div>
      ${instructions.map((update) => `<div class="line own"><div class="message-content" ${messageAnchor(update)}>
        <div class="byline">Task instruction</div><div class="message-text">${h(update.text)}</div>${quoteAction(update)}</div></div>`).join("")}
      <div class="line answer">${threadAvatar(current)}<div class="message-content" ${messageAnchor(reply)}>
        ${run.output ? `<div class="byline">${h(current.name)}</div><div class="message-text">${h(run.output)}</div>${quoteAction(reply)}` :
          outputPreview(run, current.name)}
        ${replyFiles.map((file) => fileLink(file, has("run-input-artifacts"))).join("")}
        ${runCard(current, run, true, replyFiles)}
      </div></div></article>`;
  }).join("");
}

function renderGroup(current: Thread, messages: Iterable<Message | GroupMessage> = current.messages.values()) {
  const byMessage = new Map<string, Run[]>();
  for (const run of current.runs.values()) {
    const source = current.source.get(run.id);
    if (source) byMessage.set(source, [...(byMessage.get(source) ?? []), run]);
  }
  return [...messages].sort((a, b) => a.at.localeCompare(b.at)).map((message) => {
    const mine = message.authorKind === "user" && message.authorId === overview.user.id;
    const mentions = message.mentionedBotIds.map((id) => `@${h(nameOf(id))}`).join(" ");
    const runs = byMessage.get(message.id) ?? [];
    const origin = message.authorKind === "bot" && message.runId
      ? threadMessage(current, current.source.get(message.runId) ?? "") : undefined;
    const quote = message.replyTo ?? (origin && { messageId: origin.id, authorName: origin.authorName, text: origin.text });
    return `<article class="turn"><div class="line ${mine ? "own" : "answer"}">
      ${mine ? "" : avatar(message.authorName, message.authorKind, memberAvatarUrl(current, message.authorId))}
      <div class="message-content" ${messageAnchor(message)}><div class="byline"><strong>${h(message.authorName)}</strong>
        ${message.authorKind === "bot" ? "<span>Bot</span>" : message.authorSubjectKind ? "<span>Service principal</span>" : ""}
        <time datetime="${h(message.at)}">${time(message.at)}</time></div>
        ${renderQuote(current, quote)}
        ${message.text ? `<div class="message-text">${mentions ? `<span class="mentioned">${mentions}</span>` : ""}${h(message.text)}</div>` : ""}
        ${message.artifacts?.map((file) => fileLink(file, has("group-artifacts"))).join("") ?? ""}
        ${quoteAction(message)}
        ${message.routing?.kind === "quiet" && mine ? '<small class="byline">No Bot assigned</small>' : ""}
        ${message.routing?.kind === "coordinator" ? `<small class="byline">Coordinator · ${h(nameOf(message.routing.botIds[0]))}</small>` : ""}
        ${runs.map((run) => runCard(current, run, mine)).join("")}</div></div></article>`;
  }).join("");
}

function fileLink(file: ArtifactReference, reference = false) {
  return `<div class="artifact">${artifactThumbnail(file)}<a href="/api/artifacts/${segment(file.id)}/download" download>${h(file.name)}</a>
    ${artifactPreviewButton(file, has("artifact-preview"))}
    ${reference ? `<button type="button" data-cmd="reference-artifact" data-id="${h(file.id)}"
      aria-label="${h(`Reference ${file.name}`)}">Reference</button>` : ""}</div>`;
}

function referenceArtifact(current: Thread, { id, name, size, mediaType }: ArtifactReference): boolean {
  if (!current.references.has(id) && current.references.size >= 8) {
    notice("A message can reference at most 8 files.");
    return false;
  }
  current.references.set(id, { id, name, size, mediaType });
  drawReferences(current);
  return true;
}

async function showGroupFiles(current: Thread) {
  const files = await api<Artifact[]>(`/api/groups/${segment(current.id)}/artifacts`);
  if (thread !== current) return;
  const dialog = controls("Group files", `<div class="sheet-body">${files.length ? `<ul class="settings-list panel-list">${files.map((file) =>
    `<li>${fileLink(file)}<button type="button" data-reference="${h(file.id)}" aria-label="Reference ${h(file.name)}">Reference</button></li>`).join("")}</ul>`
    : '<p class="panel-empty">No shared files in this group yet.</p>'}</div>`);
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-reference]")) button.onclick = () => {
    const file = files.find(({ id }) => id === button.dataset.reference);
    if (!file || thread !== current || !referenceArtifact(current, file)) return;
    dialog.close();
    $("#message-text").focus();
  };
}

function newEntry(kind: "bot" | "group") {
  const bot = kind === "bot";
  const dialog = controls(bot ? "New Bot" : "New group", `<form class="sheet-body" id="new-entry">
    <label>Name<input name="name" required maxlength="100" autocomplete="off"></label>
    ${bot ? '<label>Bot instructions<textarea name="instructions" rows="4" required maxlength="4000" placeholder="What should this bot do?"></textarea></label>' : ""}
    <button type="submit" class="primary">${bot ? "Create and chat" : "Create group"}</button></form>`);
  const form = $<HTMLFormElement>("#new-entry");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const get = formValues(form);
      if (bot) {
        const name = get("name");
        const instructions = get("instructions");
        const pending = has("bot-creation-idempotency") ? await pendingBotCreations.prepare([overview.user.id, name, instructions]) : undefined;
        const entry = await api<Bot>("/api/bots", { name, instructions, key: pending?.key });
        if (pending) pendingBotCreations.complete(pending);
        const index = overview.bots.findIndex(({ id }) => id === entry.id);
        if (index === -1) overview.bots.push(entry);
        else overview.bots[index] = entry;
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
  const remaining = ownedBots().filter((bot) => !current.members.some(({ id }) => id === bot.id));
  const dialog = controls("Group members", `<div class="sheet-body">
    <ul class="member-list panel-list">${current.members.map((member) => `<li>${avatar(member.name, member.kind, memberAvatarUrl(current, member.id))}<div><strong>${h(member.name)}</strong>
      <small>${member.kind === "bot" ? "Bot" : `${member.subjectKind ? "Service principal" : "Person"}${member.id === ownerId ? " · Group owner" : ""}`}</small></div>
      ${owner && member.id !== ownerId ? `<button type="button" data-member-id="${h(member.id)}" data-kind="${member.kind}" aria-label="Remove ${h(member.name)}">Remove</button>` : ""}</li>`).join("")}</ul>
    ${owner ? `<section class="settings-section panel-section"><h3>Add members</h3>
      ${remaining.length ? `<form id="add-bot" class="inline-form"><label>Add Bot<select name="memberId" required>
        ${choiceOptions(remaining, '<option value="">Select a Bot</option>')}</select></label><button type="submit">Add</button></form>` : ""}
      <form id="add-human" class="inline-form"><label>Person or service principal ID<input name="memberId" required maxlength="64" autocomplete="off"></label><button type="submit">Add</button></form></section>` : ""}
  </div>`);
  const path = `/api/groups/${segment(current.id)}/members`;
  async function updated() {
    current.members = await api(path);
    if (thread === current && dialog.open) {
      pruneMentions(current);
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
    void api(`${path}/${segment(button.dataset.kind!)}/${segment(button.dataset.memberId!)}`, undefined, "DELETE").then(updated).catch(noticeError);
  };
}

async function showInbox() {
  await refreshInbox({ requireSnapshot: true });
  const dialog = controls("Needs attention", '<div class="sheet-body" id="inbox-items"></div>');
  drawInbox($("#inbox-items", dialog));
}

function drawInbox(element: HTMLElement) {
  const html = inbox.length ? inbox.map((action) => `<article class="inbox-entry panel-row">
    <div><strong>${h(nameOf(action.botId))}</strong><p>${h(action.parameters.question ?? action.parameters.reason ?? action.toolName)}</p></div>
    <button type="button" data-cmd="open-action" data-id="${h(action.runId)}" data-action="${h(action.id)}">Open task</button></article>`).join("")
    : '<p class="panel-empty">Nothing needs your attention.</p>';
  if (element.innerHTML === html) return;
  const focused = document.activeElement;
  const active = focused instanceof HTMLElement && element.contains(focused) ? focused.dataset.action : undefined;
  element.innerHTML = html;
  if (active) {
    const buttons = [...element.querySelectorAll<HTMLButtonElement>("button")];
    const next = buttons.find((button) => button.dataset.action === active) ?? buttons[0]
      ?? element.closest("dialog")?.querySelector<HTMLButtonElement>("[data-close]");
    next?.focus({ preventScroll: true });
  }
}

async function openAction(id: string) {
  const path = `/api/runs/${segment(id)}`;
  const summary = await api<RunSummary>(path + "/summary");
  const { run, botName } = summary;
  if (run.groupId || (run.conversationId && overview.bots.some(({ id: botId }) => botId === run.botId))) {
    const group = run.groupId;
    ($("#sheet") as HTMLDialogElement).close();
    await select({ kind: group ? "group" : "bot", id: group ?? run.botId, conversationId: run.conversationId ?? undefined }, "push");
    const findItem = () => runAnchor(id) ?? $("#chat-log").querySelector<HTMLElement>(`[data-run-id="${CSS.escape(id)}"]`);
    let item = findItem();
    const current = thread;
    if (!item && group && current?.kind === "group" && current.id === group && has("group-run-context")) {
      try {
        const context = await api<GroupRunContext>(`/api/groups/${segment(group)}/runs/${segment(id)}/context`);
        if (thread !== current) return;
        current.located = context;
        for (const related of context.runs) {
          if (!current.runs.has(related.id)) current.runs.set(related.id, related);
          current.source.set(related.id, context.source.id);
        }
        drawLog(current);
        item = findItem();
      } catch (error) {
        if (thread !== current) return;
        if (!(error instanceof ChatError) || error.status !== 404) throw error;
      }
    }
    if (item) {
      if (group && current?.kind === "group") void refreshArtifacts(current, run.childRunId ? [id, run.childRunId] : [id]);
      const anchor = item.hasAttribute("data-run-anchor") ? item : item.closest<HTMLElement>("[data-message-id]");
      anchor?.focus({ preventScroll: true });
      item.scrollIntoView({ block: "center" });
      return;
    }
  }
  const artifacts = await api<Artifact[]>(path + "/artifacts");
  const dialog = controls(botName, '<div id="detached-run" class="sheet-body"></div>');
  const detail = $<HTMLElement>("#detached-run", dialog);
  let previousMarkup = "";
  function render({ run: current, failureStage }: RunSummary, actions: ActionRequest[], files: Artifact[]) {
    const output = current.output ?? current.outputPreview;
    const markup = `<section class="panel-section settings-section">
      <div class="panel-heading"><h3>Request</h3><span class="status" data-state="${h(current.state)}">${h(labels[current.state])}</span></div>
      <p class="panel-text">${h(current.input)}</p>
      ${failureStage ? `<p class="muted">${h(failureStageName[failureStage])}</p>` : ""}
      ${current.error && current.state !== "cancelled" ? `<p class="muted">${h(failure(current.error))}</p>` : ""}
      </section>
      ${actions.map((item) => actionCard(item, botName, { reviewGmail: true })).join("")}
      ${output ? `<section class="panel-section settings-section"><h3>Result</h3><p class="panel-text">${h(output)}</p></section>` : ""}
      ${files.length ? `<section class="panel-section settings-section"><h3>Files</h3>
        ${files.map((item) => artifactLink(item, { canPreview: has("artifact-preview") })).join("")}</section>` : ""}`;
    if (previousMarkup !== markup) {
      detail.innerHTML = markup;
      previousMarkup = markup;
    }
  }
  render(summary, inbox.filter(({ runId }) => runId === id), artifacts);
  if (isDone(run.state)) return;
  let refresh: ReturnType<typeof setTimeout>;
  let revision = 0;
  function scheduleRefresh() {
    clearTimeout(refresh);
    refresh = setTimeout(() => void update(), 100);
  }
  const feed = observeEvents<RunEvent>(path + "/events", 0, scheduleRefresh, (status, reconnected) => {
    if (reconnected) scheduleRefresh();
    if (status === "unavailable" && detail.isConnected) {
      revision += 1;
      clearTimeout(refresh);
      detail.textContent = "This task is currently unavailable.";
    }
  });
  function close() {
    clearTimeout(refresh);
    feed.close();
  }
  async function update() {
    if (!detail.isConnected || !dialog.open) return close();
    const request = ++revision;
    try {
      const [current, actions, files] = await Promise.all([
        api<RunSummary>(path + "/summary"), api<ActionRequest[]>(`/api/actions?runId=${segment(id)}`), api<Artifact[]>(path + "/artifacts"),
      ]);
      if (!detail.isConnected || !dialog.open || request !== revision) return;
      render(current, actions, files);
      if (isDone(current.run.state)) close();
    } catch (error) {
      if (detail.isConnected && dialog.open && request === revision) noticeError(error);
    }
  }
  dialog.addEventListener("close", close, { once: true });
}

async function resolveAction(id: string, decision: string, text?: string) {
  await api(`/api/actions/${segment(id)}`, { decision, text });
  await refreshActions();
}

async function refreshActions() {
  await refreshInbox();
  if (thread?.kind === "bot") await refreshPrivate(thread);
}

async function showModelUsage() {
  const { totals, buckets } = await api<UsageReport>("/api/usage?groupBy=bot");
  const format = new Intl.NumberFormat();
  const number = (value: number) => h(format.format(value));
  controls("Model usage", `<div class="sheet-body">
    <p class="muted">This month (UTC)</p>
    <dl class="usage-totals">
      <div><dt>Model calls</dt><dd>${number(totals.calls)}</dd></div>
      <div><dt>Reported tokens</dt><dd>${number(totals.inputTokens + totals.outputTokens)}</dd></div>
      <div><dt>Denied calls</dt><dd>${number(totals.deniedCalls)}</dd></div>
    </dl>
    ${totals.unknownCalls + totals.unreportedCalls
      ? `<p class="muted">Token counts are unavailable for ${number(totals.unknownCalls + totals.unreportedCalls)} calls.</p>` : ""}
    ${buckets.length ? `<table class="usage-table">
      <thead><tr><th scope="col">Bot</th><th scope="col">Calls</th><th scope="col">Reported tokens</th><th scope="col">Denied</th></tr></thead>
      <tbody>${buckets.map(({ key, calls, inputTokens, outputTokens, deniedCalls }) => `<tr>
        <th scope="row">${h(overview.bots.find(({ id }) => id === key)?.name ?? key ?? "Bot")}</th>
        <td>${number(calls)}</td><td>${number(inputTokens + outputTokens)}</td><td>${number(deniedCalls)}</td>
      </tr>`).join("")}</tbody>
    </table>` : ""}
  </div>`);
}

async function perform(button: HTMLButtonElement) {
  const { cmd, id = "" } = button.dataset;
  const current = thread;
  switch (cmd) {
    case "reload": return start();
    case "navigation": {
      const open = !$(".layout").classList.contains("nav-open");
      setNavigationOpen(open, !open);
      return;
    }
    case "sign-out":
      current?.upload?.abort();
      await api("/api/sign-out", {});
      current?.events?.close();
      inboxFeed?.close();
      inboxFeed = undefined;
      clearTimeout(inboxRefresh);
      inboxRefresh = undefined;
      inboxVersion++;
      thread = undefined;
      inbox = [];
      drafts.clear();
      pendingDispatches.clear();
      pendingBotCreations.clear();
      clearSteeringSubmissions();
      return signIn();
    case "select": return select({ kind: button.dataset.kind === "group" ? "group" : "bot", id }, "push");
    case "refresh-thread": if (current) return select(current); break;
    case "new-bot": return newEntry("bot");
    case "new-group": return newEntry("group");
    case "inbox": return showInbox();
    case "open-action": return openAction(id);
    case "open-private-conversation":
      $<HTMLDialogElement>("#sheet").close();
      return select({ kind: "bot", id, conversationId: button.dataset.conversation }, "push");
    case "members":
      if (current) {
        current.members = await api(`/api/groups/${segment(current.id)}/members`);
        if (thread === current) { pruneMentions(current); drawHeader(current); drawMentions(current); showMembers(current); }
      }
      break;
    case "bot-settings": if (current?.kind === "bot") return botSettings(current.id, has("bot-memory"), has("bot-memory-capture"), overview.user, profileChanged); break;
    case "group-files": if (current?.kind === "group") return showGroupFiles(current); break;
    case "preview-artifact": return openArtifactPreview(id);
    case "quote-message": {
      const message = current && threadMessage(current, id);
      if (current && message) {
        const { authorName, text } = message;
        current.quote = { messageId: id, authorName, text: text.slice(0, 480).toWellFormed() };
        drawReferences(current);
        $("#message-text").focus();
      }
      break;
    }
    case "remove-quote":
      if (current) {
        current.quote = undefined;
        drawReferences(current);
        $("#message-text").focus();
      }
      break;
    case "jump-to-quote": {
      const target = messageElement(id);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
      break;
    }
    case "reference-artifact": {
      if (!current) break;
      const messageId = button.closest<HTMLElement>("[data-message-id]")?.dataset.messageId ?? "";
      const attachments = threadMessage(current, messageId)?.artifacts ?? [];
      const files = current.kind === "group" && has("group-artifacts") ? attachments
        : current.kind === "bot" && has("run-input-artifacts") ? [...attachments, ...Array.from(current.artifacts.values()).flat()] : [];
      const file = files.find((candidate) => candidate.id === id);
      if (file && referenceArtifact(current, file)) $("#message-text").focus();
      break;
    }
    case "remove-file-reference":
      if (current) {
        current.references.delete(id);
        drawReferences(current);
        $("#message-text").focus();
      }
      break;
    case "usage": return showModelUsage();
    case "automations": return automations(ownedBots(), overview.groups, overview.features, {
      async createConnectorTrigger(spec, reload) {
        const pending = has("connector-trigger-creation-idempotency")
          ? await pendingDispatches.prepare([overview.user.id, "create-connector-trigger", spec]) : undefined;
        await api("/api/connector-triggers", { ...spec, key: pending?.key });
        await reload();
        if (pending) pendingDispatches.complete(pending);
      },
      async createWebhook(spec, reveal) {
        const pending = has("webhook-creation-idempotency")
          ? await pendingDispatches.prepare([overview.user.id, "create-webhook", spec]) : undefined;
        const registration = await api<WebhookCreation>("/api/webhooks", { ...spec, key: pending?.key });
        await reveal(registration);
        if (pending) pendingDispatches.complete(pending);
      },
      async createSchedule(spec, reload) {
        const pending = has("schedule-creation-idempotency")
          ? await pendingDispatches.prepare([overview.user.id, "create-schedule", spec]) : undefined;
        await api("/api/schedules", { ...spec, key: pending?.key });
        await reload();
        if (pending) pendingDispatches.complete(pending);
      },
      async runSchedule(scheduleId) {
        const pending = await pendingDispatches.prepare([overview.user.id, "schedule-run", scheduleId]);
        const receipt = await api<ScheduleOccurrence>(`/api/schedules/${segment(scheduleId)}/run`, { key: pending.key });
        pendingDispatches.complete(pending);
        return receipt;
      },
    });
    case "connections": return has("app-connections")
      ? connections(ownedBots(), overview.groups)
      : controls("Connected apps", `<div class="sheet-body"><p>No connector provider is configured.</p>
        <p>Set <code>HYPERBOT_COMPOSIO_API_KEY</code> on the Hyperbot server using a key from your Composio project. Then return here to connect your accounts and choose which tools a Bot can use.</p></div>`);
    case "done-mentions":
      $<HTMLDetailsElement>("#mentions").open = false;
      $("#message-text").focus();
      break;
    case "new-conversation": {
      if (current?.kind === "bot" && current.conversationId) {
        const field = $<HTMLTextAreaElement>("#message-text");
        const attach = document.querySelector<HTMLButtonElement>("#attach-files");
        const wasDisabled = field.disabled;
        const attachWasDisabled = attach?.disabled ?? false;
        button.disabled = field.disabled = true;
        if (attach) attach.disabled = true;
        updateSendButton(current);
        try {
          const pending = await pendingDispatches.prepare([overview.user.id, "new-private-conversation", current.id]);
          if (current !== thread) break;
          const conversation = await api<Conversation>(`/api/bots/${segment(current.id)}/conversations`, { key: pending.key });
          pendingDispatches.complete(pending);
          if (current !== thread) break;
          return select({ kind: "bot", id: current.id, conversationId: conversation.id }, "push");
        } finally {
          if (current === thread) {
            button.disabled = false;
            field.disabled = wasDisabled;
            if (attach) attach.disabled = attachWasDisabled;
            updateSendButton(current);
          }
        }
      }
      break;
    }
    case "desktop": return openDesktop({
      botId: id, name: button.dataset.name ?? nameOf(id), runId: button.dataset.run || undefined, actionId: button.dataset.action || undefined,
      expectedAttempt: button.dataset.attempt ? Number(button.dataset.attempt) : undefined,
    }, () => void refreshInbox());
    case "gmail-search": return reviewGmail(id, button.dataset.query ?? "", refreshActions);
    case "resolve": return resolveAction(id, button.dataset.decision ?? "", button.dataset.answer);
    case "steer": return addRunInstruction(id, overview.user.id);
    case "cancel": {
      const previous = current?.runs.get(id);
      try {
        const run = await api<Run>(`/api/runs/${segment(id)}/cancel`, { expectedAttempt: Number(button.dataset.attempt) });
        if (current && current === thread && current.runs.get(id) === previous) {
          current.runs.set(run.id, run);
          drawLog(current);
        }
      } catch (error) {
        if (current && current === thread && error instanceof ChatError && error.code === "run_attempt_changed") {
          if (current.kind === "group") await refreshGroupRun(current, id);
          else await refreshPrivate(current).catch(() => {});
        }
        throw error;
      }
      await refreshInbox();
      break;
    }
    case "retry-handoff": {
      const previous = current?.runs.get(id);
      const run = await api<Run>(`/api/runs/${segment(id)}/retry-handoff`,
        { key: crypto.randomUUID(), expectedAttempt: Number(button.dataset.attempt) });
      if (current && current === thread && current.runs.get(id) === previous) {
        current.runs.set(run.id, run);
        drawLog(current);
      }
      break;
    }
    case "retry-delivery": {
      const runId = button.dataset.run;
      if (current?.kind !== "group" || !runId) return;
      const receipt = await api<ResultDelivery>(`/api/runs/${segment(runId)}/deliveries/${segment(id)}/retry`, {});
      if (receipt.status === "published") {
        removePendingDelivery(current, runId, receipt.artifactId);
        const files = current.artifacts.get(runId);
        if (receipt.artifactId && files) current.artifacts.set(runId, files.map((file) =>
          file.id === receipt.artifactId ? { ...file, published: true } : file));
      } else notice("Delivery is pending. Saved results are still available.");
      if (current === thread) drawLog(current);
      break;
    }
    case "publish":
      try { await api(`/api/artifacts/${segment(id)}/publish`, {}); }
      finally { if (current && button.dataset.run) await refreshArtifacts(current, [button.dataset.run]); }
      break;
    case "artifacts":
      if (current) {
        await refreshArtifacts(current, [id], { requireFiles: true });
        if (thread !== current) break;
        const items = current.artifacts.get(id) ?? [];
        if (!items.length) notice("There are no files for this task yet.");
      }
      break;
    case "clear-located":
      if (current) {
        current.located = undefined;
        drawLog(current, true);
        $("#message-text").focus();
      }
      break;
    case "older":
      if (current?.before) {
        const conversation = current.kind === "group" ? `groups/${segment(current.id)}`
          : `conversations/${segment(current.conversationId!)}`;
        const page = await api<GroupChatPage | ConversationPage>(`/api/${conversation}/chat?before=${segment(current.before)}`);
        if (thread !== current) return;
        const log = $("#chat-log");
        const oldHeight = log.scrollHeight;
        const oldTop = log.scrollTop;
        loadPage(current, page, true);
        drawLog(current);
        log.scrollTop = oldTop + log.scrollHeight - oldHeight;
        const legacyRuns = page.runs.filter(({ run }) => !current.artifacts.has(run.id));
        if (legacyRuns.length) void refreshArtifacts(current, legacyRuns.map(({ run }) => run.id));
      }
      break;
  }
}

document.addEventListener("click", (event) => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-cmd]") : null;
  if (!button || button.disabled) return;
  button.disabled = button.dataset.cmd !== "preview-artifact";
  void perform(button).catch(noticeError).finally(() => { button.disabled = false; });
});
matchMedia("(max-width: 730px)").addEventListener("change", ({ matches }) => {
  if (!matches && root.querySelector(".layout.nav-open")) setNavigationOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
  if (!root.querySelector(".layout.nav-open")) return;
  event.preventDefault();
  setNavigationOpen(false, true);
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
