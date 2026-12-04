import type { AppConnection, Bot, BotModelCatalog, BotTool, ConnectionGrant, ConnectionLink, ConnectionLinkStatus, ConnectorToolkit, Group, LocalUser, Memory,
  MemoryRevision } from "@hyperbot/contracts";
import { $, ChatError, api, avatar, choiceOptions, controls, errorMessage, formValues, h, notice, noticeError, segment, submitted } from "@hyperbot/local-app/view";

import { bindPanelTabs, panelTabBar } from "./panel-tabs.js";

export function botAvatarUrl(bot?: Pick<Bot, "id" | "hasAvatar" | "profileVersion">) {
  return bot?.hasAvatar ? `/api/bots/${segment(bot.id)}/avatar?v=${bot.profileVersion ?? 1}` : undefined;
}

async function encodeAvatar(file: File) {
  if (file.size > 8 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new ChatError(400, "invalid_avatar_image");
  }
  const image = await createImageBitmap(file).catch(() => { throw new ChatError(400, "unreadable_avatar_image"); });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const side = Math.min(image.width, image.height);
    canvas.getContext("2d")!.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 96, 96);
    return canvas.toDataURL("image/png").split(",")[1];
  } finally { image.close(); }
}

export async function botSettings(botId: string, memoryEnabled: boolean, captureAvailable: boolean, user: LocalUser, onSaved: (bot: Bot) => void, editingId?: string, initialPanel?: string) {
  const path = `/api/bots/${segment(botId)}`;
  const availableModels = api<BotModelCatalog>("/api/models").catch(() => undefined);
  const [bot, tools, memories, capture] = await Promise.all([
    api<Bot>(path), api<BotTool[]>(`${path}/tools`), memoryEnabled ? api<Memory[]>(`${path}/memories`) : [],
    captureAvailable ? api<{ enabled: boolean }>(`${path}/memory-capture`) : undefined,
  ]);
  const reopen = (memoryId?: string) => botSettings(botId, memoryEnabled, captureAvailable, user, onSaved, memoryId, view.dataset.activePanel);
  const editing = memories.find(({ id }) => id === editingId);
  const visibility = (item: Memory) => item.visibility === "shared" ? "Available in the bot’s groups" : "Private to me";
  const dialog = controls(`${bot.name} settings`, `<div class="sheet-body" data-bot-settings>
    ${panelTabBar("Bot settings", [
      { id: "bot-profile-panel", label: "Profile" }, { id: "bot-tools-panel", label: "Tools" },
      ...(memoryEnabled ? [{ id: "bot-memory-panel", label: "Memory" }] : []),
    ])}
    <section class="settings-section panel-section" id="bot-profile-panel"><h3>Bot profile</h3><form id="bot-profile">
      <label>Display name<input name="name" required maxlength="100" value="${h(bot.name)}"></label>
      <label>Bot instructions<textarea name="instructions" rows="3" required maxlength="4000">${h(bot.instructions)}</textarea></label>
      <label>Model<select name="modelId" aria-label="Model" disabled><option>Loading models…</option></select></label>
      <div class="profile-avatar-field">${avatar(bot.name, "bot", botAvatarUrl(bot))}
        <label>Upload avatar<input name="avatar" type="file" accept="image/png,image/jpeg,image/webp"></label></div>
      ${bot.hasAvatar ? '<label class="inline-form"><input name="removeAvatar" type="checkbox">Remove current avatar</label>' : ""}
      <div class="panel-actions"><button class="primary" type="submit">Save profile</button></div>
    </form></section>
    <section class="settings-section panel-section" id="bot-tools-panel" hidden><h3>Tools</h3>
    <label>Find a tool<input type="search" data-settings-tool-search autocomplete="off"></label>
    <p role="status" class="panel-empty" data-settings-tool-empty hidden>No matching tools.</p>
    <ul class="settings-list panel-list">${tools.map((tool) => `<li><label><input type="checkbox" data-tool="${h(tool.name)}" ${tool.enabled ? "checked" : ""}>
      <span><strong>${h(toolTitle(tool.name))}</strong><small>${h(tool.description)}</small></span></label></li>`).join("")}</ul></section>
    ${memoryEnabled ? `<section class="settings-section panel-section" id="bot-memory-panel" hidden><h3>Bot Memory</h3>
      ${capture ? `<label class="inline-form"><input type="checkbox" id="memory-capture" ${capture.enabled ? "checked" : ""}> Learn preferences from my private chats</label>` : ""}
      ${memories.length ? `<ul class="settings-list panel-list">${memories.map((item) =>
      `<li class="stacked"><span>${h(item.text)}</span><small>${h([visibility(item), ...(item.pinned ? ["Pinned preference"] : []), ...item.tags].join(" · "))}</small>
        <div class="actions"><button type="button" data-edit-memory="${h(item.id)}">Edit</button>
        <button type="button" data-delete-memory="${h(item.id)}">Delete</button>
        <button type="button" data-memory-history="${h(item.id)}" aria-expanded="false"
          aria-controls="memory-history-${h(item.id)}">Revision history</button></div>
        <div id="memory-history-${h(item.id)}" data-memory-revisions hidden></div></li>`).join("")}</ul>` : '<p class="panel-empty">No saved memories yet.</p>'}
    <form id="memory-form">
      <label>${editing ? "Edit memory" : "New memory"}<textarea name="text" rows="2" required maxlength="1000">${h(editing?.text)}</textarea></label>
      <div class="form-row"><label>Visibility<select name="visibility"><option value="private">Private to me</option>
        <option value="shared" ${editing?.visibility === "shared" ? "selected" : ""}>Bot groups</option></select></label>
      <label>Tags (comma-separated)<input name="tags" value="${h(editing?.tags.join(", "))}" maxlength="334"></label></div>
      <label class="inline-form"><input name="pinned" type="checkbox" ${editing?.pinned ? "checked" : ""}>Pin as a preference</label>
      <div class="panel-actions"><button class="primary" type="submit">${editing ? "Save changes" : "Save memory"}</button>
      ${editing ? '<button type="button" data-close-memory-edit>Cancel editing</button>' : ""}</div>
    </form></section>` : ""}</div>`);
  const view = $("[data-bot-settings]", dialog);
  bindPanelTabs(view, initialPanel);
  if (editing) $<HTMLTextAreaElement>('#memory-form textarea', view).focus();
  const search = $<HTMLInputElement>("[data-settings-tool-search]", view);
  const noMatch = $("[data-settings-tool-empty]", view);
  const toolRows = [...view.querySelectorAll<HTMLElement>("#bot-tools-panel li")];
  function filterTools() {
    const query = search.value.trim().toLowerCase();
    for (const row of toolRows) row.hidden = !(row.textContent ?? "").toLowerCase().includes(query);
    noMatch.hidden = toolRows.some((row) => !row.hidden);
  }
  search.oninput = filterTools;
  filterTools();
  const profile = $<HTMLFormElement>("#bot-profile", dialog);
  const model = $<HTMLSelectElement>('select[name="modelId"]', profile);
  void availableModels.then((catalog) => {
    if (!dialog.open || !model.isConnected) return;
    const models = catalog?.models ?? [];
    const currentMissing = bot.modelId && !models.some(({ id }) => id === bot.modelId);
    model.innerHTML = `<option value="">Deployment default${catalog ? ` (${h(catalog.defaultModelId)})` : ""}</option>
      ${currentMissing ? `<option value="${h(bot.modelId)}" selected>${h(bot.modelId)} (current)</option>` : ""}
      ${models.map(({ id }) => `<option value="${h(id)}" ${id === bot.modelId ? "selected" : ""}>${h(id)}</option>`).join("")}`;
    model.disabled = !catalog && !bot.modelId;
  });
  const file = $<HTMLInputElement>('input[name="avatar"]', profile);
  const removeAvatar = profile.querySelector<HTMLInputElement>('input[name="removeAvatar"]');
  if (removeAvatar) {
    file.onchange = () => { if (file.files?.length) removeAvatar.checked = false; };
    removeAvatar.onchange = () => { if (removeAvatar.checked) file.value = ""; };
  }
  profile.onsubmit = (event) => {
    event.preventDefault();
    void submitted(profile, async () => {
      const value = formValues(profile);
      const chosenModel = value("modelId") || null;
      const modelId = model.disabled || chosenModel === (bot.modelId ?? null) ? undefined : chosenModel;
      const picked = file.files?.[0];
      const avatar = picked ? await encodeAvatar(picked) : removeAvatar?.checked ? null : undefined;
      const updated = await api<Bot>(path, {
        name: value("name"), instructions: value("instructions"), avatar, expectedVersion: bot.profileVersion,
        modelId,
      }, "PATCH");
      onSaved(updated);
      if (dialog.open && profile.isConnected) await reopen(editingId);
    });
  };
  for (const box of dialog.querySelectorAll<HTMLInputElement>("input[data-tool]")) box.onchange = async () => {
    box.disabled = true;
    try { await api(`${path}/tools`, { name: box.dataset.tool, enabled: box.checked }, "PUT"); }
    catch (error) { box.checked = !box.checked; noticeError(error); }
    finally { box.disabled = false; }
  };
  const captureBox = dialog.querySelector<HTMLInputElement>("#memory-capture");
  if (captureBox) captureBox.onchange = async () => {
    captureBox.disabled = true;
    try { await api(`${path}/memory-capture`, { enabled: captureBox.checked }, "PUT"); }
    catch (error) { captureBox.checked = !captureBox.checked; noticeError(error); }
    finally { captureBox.disabled = false; }
  };
  const form = dialog.querySelector<HTMLFormElement>("#memory-form");
  if (!form) return;
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const field = formValues(form);
      const data = {
        text: field("text"), visibility: field("visibility"), pinned: new FormData(form).has("pinned"),
        tags: field("tags").split(/[,\uff0c]/).map((tag) => tag.trim()).filter(Boolean),
      };
      if (editing) await api(`${path}/memories/${segment(editing.id)}`, { ...data, expectedVersion: editing.version }, "PATCH");
      else await api(`${path}/memories`, data);
      await reopen();
    });
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-edit-memory]")) button.onclick = () =>
    void reopen(button.dataset.editMemory).catch(noticeError);
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-memory-history]")) button.onclick = async () => {
    const panel = $<HTMLElement>("[data-memory-revisions]", button.closest("li")!);
    panel.hidden = !panel.hidden;
    button.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) return;
    panel.innerHTML = '<p role="status">Loading revision history…</p>';
    button.disabled = true;
    try {
      const revisions = await api<MemoryRevision[]>(`${path}/memories/${segment(button.dataset.memoryHistory!)}/history`);
      if (dialog.open && panel.isConnected) panel.innerHTML = memoryHistory(revisions, user);
    } catch (error) {
      if (dialog.open && panel.isConnected) panel.textContent = errorMessage(error);
    } finally { button.disabled = false; }
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-delete-memory]")) button.onclick = async () => {
    const item = memories.find(({ id }) => id === button.dataset.deleteMemory);
    if (!item) return;
    button.disabled = true;
    try {
      await api(`${path}/memories/${segment(item.id)}?expectedVersion=${item.version}`, undefined, "DELETE");
      if (dialog.open && button.isConnected) await reopen();
    } catch (error) {
      if (!dialog.open || !button.isConnected) return;
      if (error instanceof ChatError && error.code === "memory_version_conflict") await reopen().catch(() => {});
      noticeError(error);
    } finally { button.disabled = false; }
  };
  dialog.querySelector("[data-close-memory-edit]")?.addEventListener("click", () => void reopen().catch(noticeError));
  if (editing) form.querySelector("textarea")?.focus();
}

function memoryHistory(revisions: MemoryRevision[], user: LocalUser) {
  const kinds = { legacy: "Imported", manual: "Manual", conversation: "Private chat instruction", agent: "Bot suggestion" };
  const operations = { created: "Create", updated: "Update", deleted: "Delete" };
  const dateTime = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
  return `<ul class="settings-list">${revisions.toReversed().map(({ at, operation, source, version }) => {
    const actor = source.userId === user.id ? user.name : source.userId;
    return `<li class="stacked"><strong>${h(operations[operation])} · ${h(kinds[source.kind])}</strong>
      <small>Version ${h(version)}${actor ? ` · ${h(actor)}` : ""}${at ? ` · <time datetime="${h(at)}">${h(dateTime.format(new Date(at)))}</time>` : ""}</small>
      ${source.runId ? `<button type="button" data-cmd="open-action" data-id="${h(source.runId)}">Open source task</button>` : ""}</li>`;
  }).join("")}</ul>`;
}

function toolTitle(tool: string) {
  const names: Record<string, string> = {
    computer_view: "View computer screen", computer_input: "Control the computer", computer_request_takeover: "Request human takeover",
    computer_read_window: "Read the active window", computer_browser_read: "List browser tabs", computer_browser_input: "Control the browser",
    computer_export_file: "Save a computer file as an artifact", computer_stage_artifact: "Copy an attachment to the computer",
    ask_user: "Ask the user", save_text_artifact: "Deliver a text file", get_utc_time: "Get UTC time",
    propose_bot_memory: "Request to save memory",
  };
  return names[tool] ?? tool;
}

function authorizationPanel(link: ConnectionLink, status: ConnectionLinkStatus["status"]) {
  const labels = { pending: "Waiting for authorization.", active: "Authorization complete. Account connected.", expired: "The authorization link expired. Get a new link.",
    revoked: "The authorized account was revoked." };
  const url = status === "pending" ? new URL(link.url) : undefined;
  return `<section class="action-card"><h3>App authorization</h3><p role="status">${labels[status]}</p>
    ${url?.protocol === "https:" ? `<a class="button primary" href="${h(url.href)}" target="_blank" rel="noopener noreferrer">Open authorization page</a>
      <button id="refresh-connections" type="button">Refresh after authorizing</button>` : ""}</section>`;
}

let catalogCache: {
  expiresAt: number;
  request: Promise<ConnectorToolkit[]>;
  refresh?: Promise<ConnectorToolkit[]>;
} | undefined;

export function loadConnectorCatalog(): Promise<ConnectorToolkit[]> {
  if (catalogCache && catalogCache.expiresAt > Date.now()) return catalogCache.request;
  const entry = {
    expiresAt: Number.POSITIVE_INFINITY,
    request: api<ConnectorToolkit[]>("/api/connectors").then((items) => {
      entry.expiresAt = Date.now() + 5 * 60_000;
      return items;
    }).catch((error: unknown) => {
      if (catalogCache === entry) catalogCache = undefined;
      throw error;
    }),
  };
  catalogCache = entry;
  return entry.request;
}

function updatedConnectorCatalog() {
  const entry = catalogCache;
  if (!entry) return;
  entry.refresh ??= api<ConnectorToolkit[]>("/api/connectors?fresh=1").then((items) => {
    entry.request = Promise.resolve(items);
    entry.expiresAt = Date.now() + 5 * 60_000;
    return items;
  }).catch((error: unknown) => {
    entry.refresh = undefined;
    throw error;
  });
  return entry.refresh;
}

export function resetConnectorCatalog() {
  catalogCache = undefined;
}

function filterConnectorOptions(input: HTMLInputElement, select: HTMLSelectElement,
                                status: HTMLElement, emptyMessage: string) {
  const options = Array.from(select.options);
  const submit = select.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  const normalize = (value: string) => value.toLowerCase().replace(/[_-]+/g, " ").trim();
  const searchable = options.map((option) => ({
    option, text: normalize(`${option.textContent} ${option.value}`),
  }));
  const update = () => {
    const query = normalize(input.value);
    const selected = select.value;
    const matches = searchable.filter(({ text }) => text.includes(query)).map(({ option }) => option);
    select.replaceChildren(...matches);
    if (matches.some(({ value }) => value === selected)) select.value = selected;
    select.disabled = matches.length === 0;
    if (submit) submit.disabled = select.disabled;
    status.textContent = select.disabled ? emptyMessage : "";
    status.hidden = !select.disabled;
  };
  input.oninput = update;
  update();
}

export function connections(bots: Bot[], groups: Group[]) {
  const dialog = controls("Connected apps", `<div class="sheet-body" data-connection-view>
    <div data-authorization hidden></div>
    <section class="settings-section" aria-labelledby="connected-accounts-title">
      <h3 id="connected-accounts-title">Connected accounts</h3>
      <div data-accounts><p role="status">Loading connected accounts…</p></div>
    </section>
    <section class="settings-section panel-section" aria-labelledby="add-app-title">
    <h3 id="add-app-title">Add an app</h3>
    <form id="connect-toolkit" class="inline-form"><label>Find an app<input type="search" id="filter-toolkit"></label>
      <label>Connect an app<select name="toolkit" required disabled></select></label>
      <button type="submit" class="primary" disabled>Get authorization link</button></form>
    <p role="status" class="muted" data-catalog-status>Loading the Composio app catalog…</p>
    <button type="button" data-catalog-retry hidden>Retry loading apps</button>
    </section>
  </div>`);
  const view = $("[data-connection-view]", dialog);
  const authorization = $("[data-authorization]", view);
  const accounts = $("[data-accounts]", view);
  const form = $<HTMLFormElement>("#connect-toolkit", view);
  const filter = $<HTMLInputElement>("#filter-toolkit", form);
  const select = $<HTMLSelectElement>("select", form);
  const catalogStatus = $("[data-catalog-status]", view);
  const retryCatalog = $<HTMLButtonElement>("[data-catalog-retry]", view);
  let pending: ConnectionLink | undefined;
  let accountRevision = 0;
  const isOpen = () => dialog.open && view.isConnected;
  dialog.addEventListener("close", () => {
    if (!dialog.open) view.remove();
  }, { once: true });

  function renderCatalog(toolkits: ConnectorToolkit[]) {
    const selected = select.value;
    select.innerHTML = toolkits.map(({ slug, name }) =>
      `<option value="${h(slug)}">${h(name ?? (slug === "github" ? "GitHub" : slug))}</option>`).join("");
    if (toolkits.some(({ slug }) => slug === selected)) select.value = selected;
    filterConnectorOptions(filter, select, catalogStatus, "No matching apps.");
  }

  async function showCatalog() {
    catalogStatus.hidden = false;
    catalogStatus.textContent = "Loading the Composio app catalog…";
    retryCatalog.hidden = true;
    try {
      const toolkits = await loadConnectorCatalog();
      if (!isOpen()) return;
      renderCatalog(toolkits);
      void updatedConnectorCatalog()?.then((latest) => {
        if (isOpen() && JSON.stringify(latest) !== JSON.stringify(toolkits)) renderCatalog(latest);
      }).catch(() => {});
    } catch {
      if (!isOpen()) return;
      catalogStatus.textContent = "Could not load the Composio app catalog.";
      retryCatalog.hidden = false;
    }
  }
  retryCatalog.onclick = () => void showCatalog();

  function showAuthorization(link: ConnectionLink, status: ConnectionLinkStatus["status"]) {
    pending = status === "pending" ? link : undefined;
    authorization.innerHTML = authorizationPanel(link, status);
    authorization.hidden = false;
    const refresh = authorization.querySelector<HTMLButtonElement>("#refresh-connections");
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      try {
        const next = await api<ConnectionLinkStatus>(`/api/connections/link/${segment(link.id)}`);
        if (!isOpen() || pending !== link) return;
        showAuthorization(link, next.status);
        if (next.status === "active") await showAccounts();
      } catch (error) { if (isOpen()) noticeError(error); }
      finally { refresh.disabled = false; }
    };
  }

  async function showAccounts() {
    const revision = ++accountRevision;
    let list: AppConnection[];
    try { list = await api<AppConnection[]>("/api/connections"); }
    catch {
      if (!isOpen() || accountRevision !== revision) return;
      accounts.innerHTML = '<p role="status">Could not load connected accounts.</p><button type="button">Retry loading accounts</button>';
      $("button", accounts).onclick = () => void showAccounts();
      return;
    }
    if (!isOpen() || accountRevision !== revision) return;
    const active = list.filter(({ status }) => status === "active");
    const unconfirmed = list.filter(({ status, remoteRevocation }) => status === "revoked" && remoteRevocation === "pending");
    accounts.innerHTML = `${active.length ? active.map((account) => `<section class="settings-section" data-account="${h(account.id)}">
      <div class="desktop-bar"><h3>${h(account.toolkit)}</h3>
      <button type="button" data-disconnect="${h(account.id)}">Disconnect account</button></div>
      <ul class="settings-list" data-grants></ul>
      ${bots.length ? `<details><summary>Grant Bot tool access</summary><form data-grant="${h(account.id)}">
        <div class="form-row"><label>Bot<select name="botId" required>${choiceOptions(bots)}</select></label>
        <label>Scope<select name="groupId">${choiceOptions(groups, '<option value="">Private</option>')}</select></label></div>
        <label>Find a tool<input type="search" data-filter-tool></label>
        <label>Tools<select name="tool" required disabled></select></label>
        <p role="status" class="muted" data-tool-status>Loading available tools…</p>
        <button type="button" data-tool-retry hidden>Retry loading tools</button>
        <label>Fixed arguments (JSON, optional)<input name="args" placeholder='{"owner":"team","repo":"example"}'></label>
        <button type="submit" disabled>Authorize</button></form></details>` : ""}</section>`).join("")
      : '<p class="panel-empty">No connected accounts yet.</p>'}
      ${unconfirmed.length ? `<section class="settings-section"><h3>Pending remote revocations</h3>
        <ul class="settings-list">${unconfirmed.map((account) => `<li><strong>${h(account.toolkit)}</strong>
          <button type="button" data-disconnect="${h(account.id)}">Retry remote revocation</button></li>`).join("")}</ul></section>` : ""}`;
    for (const section of accounts.querySelectorAll<HTMLElement>("[data-account]")) {
      const id = section.dataset.account!;
      const path = `/api/connections/${segment(id)}`;
      const grants = $("[data-grants]", section);
      async function showGrants() {
        try {
          const items = await api<ConnectionGrant[]>(path + "/grants");
          if (!isOpen() || !section.isConnected) return;
          grants.innerHTML = items.map((grant) => `<li><span><strong>${h(grant.tool)}</strong>
            <small>${h(bots.find(({ id }) => id === grant.botId)?.name ?? "Bot")}${grant.groupId
              ? ` · ${h(groups.find(({ id }) => id === grant.groupId)?.name ?? "Group chat")}` : ""}</small></span>
            <button type="button" data-revoke="${h(grant.id)}">Revoke tool</button></li>`).join("");
          for (const button of grants.querySelectorAll<HTMLButtonElement>("[data-revoke]")) button.onclick = async () => {
            button.disabled = true;
            try { await api(path + `/grants/${segment(button.dataset.revoke!)}`, undefined, "DELETE"); await showGrants(); }
            catch (error) { if (isOpen()) noticeError(error); }
            finally { button.disabled = false; }
          };
        } catch {
          if (!isOpen() || !section.isConnected) return;
          grants.innerHTML = '<li><span>Could not load tool grants.</span><button type="button">Retry</button></li>';
          $("button", grants).onclick = () => void showGrants();
        }
      }
      void showGrants();
      const grant = section.querySelector<HTMLFormElement>("form[data-grant]");
      if (!grant) continue;
      const details = $<HTMLDetailsElement>("details", section);
      const tools = $<HTMLSelectElement>('select[name="tool"]', grant);
      const toolStatus = $("[data-tool-status]", grant);
      const retryTools = $<HTMLButtonElement>("[data-tool-retry]", grant);
      let requested = false;
      async function showTools() {
        requested = true;
        toolStatus.textContent = "Loading available tools…";
        retryTools.hidden = true;
        try {
          const slugs = await api<string[]>(path + "/tools");
          if (!isOpen() || !section.isConnected) return;
          tools.innerHTML = slugs.map((slug) => `<option value="${h(slug)}">${h(slug)}</option>`).join("");
          filterConnectorOptions($<HTMLInputElement>("[data-filter-tool]", grant!), tools, toolStatus, "No matching tools.");
        } catch {
          if (!isOpen() || !section.isConnected) return;
          toolStatus.textContent = "Could not load available tools.";
          retryTools.hidden = false;
        }
      }
      details.ontoggle = () => { if (details.open && !requested) void showTools(); };
      retryTools.onclick = () => void showTools();
      grant.onsubmit = (event) => {
        event.preventDefault();
        void submitted(grant, async () => {
          const value = formValues(grant);
          const raw = value("args");
          let fixedArguments: unknown;
          try { fixedArguments = raw ? JSON.parse(raw) : undefined; }
          catch { throw new ChatError(400, "invalid_fixed_arguments"); }
          if (fixedArguments !== undefined && (!fixedArguments || typeof fixedArguments !== "object" || Array.isArray(fixedArguments)
            || Object.values(fixedArguments).some((item) => typeof item !== "string"))) {
            throw new ChatError(400, "invalid_fixed_arguments");
          }
          await api(`${path}/grants`, { botId: value("botId"), tool: value("tool"),
            groupId: value("groupId") || undefined, fixedArguments });
          await showGrants();
        });
      };
    }
    for (const button of accounts.querySelectorAll<HTMLButtonElement>("[data-disconnect]")) button.onclick = async () => {
      button.disabled = true;
      try {
        let unconfirmed = false;
        try { await api(`/api/connections/${segment(button.dataset.disconnect!)}`, undefined, "DELETE"); }
        catch (error) {
          if (!(error instanceof ChatError) || error.code !== "connection_revoked_locally") throw error;
          unconfirmed = true;
        }
        if (!isOpen()) return;
        await showAccounts();
        if (isOpen()) notice(unconfirmed ? "Local access was revoked. Check Composio to confirm the remote account was disconnected."
          : "Account disconnected. Remote revocation confirmed.");
      } catch (error) { if (isOpen()) noticeError(error); }
      finally { button.disabled = false; }
    };
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const link = await api<ConnectionLink>("/api/connections", { toolkit: select.value });
      if (!isOpen()) return;
      if (!link.url) { await showAccounts(); return; }
      showAuthorization(link, "pending");
      $("a", authorization).focus();
    });
  };
  void showAccounts();
  void showCatalog();
}
