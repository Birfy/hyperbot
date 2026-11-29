import type { AppConnection, Bot, BotModelCatalog, BotTool, ConnectionGrant, ConnectionLink, ConnectionLinkStatus, ConnectorToolkit, Group, LocalUser, Memory,
  MemoryRevision } from "@hyperbot/contracts";
import { $, ChatError, api, avatar, choiceOptions, controls, formValues, h, notice, segment, submitted } from "@hyperbot/local-app/view";

export function botAvatarUrl(bot?: Pick<Bot, "id" | "hasAvatar" | "profileVersion">) {
  return bot?.hasAvatar ? `/api/bots/${segment(bot.id)}/avatar?v=${bot.profileVersion ?? 1}` : undefined;
}

async function encodeAvatar(file: File) {
  if (file.size > 8 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new Error("Choose a PNG, JPEG, or WebP image up to 8 MB.");
  }
  const image = await createImageBitmap(file).catch(() => { throw new Error("This image could not be read. Choose another avatar."); });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const side = Math.min(image.width, image.height);
    canvas.getContext("2d")!.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 96, 96);
    return canvas.toDataURL("image/png").split(",")[1];
  } finally { image.close(); }
}

export async function botSettings(botId: string, memoryEnabled: boolean, captureAvailable: boolean, user: LocalUser, onSaved: (bot: Bot) => void, editingId?: string) {
  const path = `/api/bots/${segment(botId)}`;
  const availableModels = api<BotModelCatalog>("/api/models").catch(() => undefined);
  const [bot, tools, memories, capture] = await Promise.all([
    api<Bot>(path), api<BotTool[]>(`${path}/tools`), memoryEnabled ? api<Memory[]>(`${path}/memories`) : [],
    captureAvailable ? api<{ enabled: boolean }>(`${path}/memory-capture`) : undefined,
  ]);
  const reopen = (memoryId?: string) => botSettings(botId, memoryEnabled, captureAvailable, user, onSaved, memoryId);
  const editing = memories.find(({ id }) => id === editingId);
  const visibility = (item: Memory) => item.visibility === "shared" ? "Available in the bot’s groups" : "Private to me";
  const dialog = controls(`${bot.name} settings`, `<div class="sheet-body">
    <section class="settings-section"><h3>Bot profile</h3><form id="bot-profile">
      <label>Display name<input name="name" required maxlength="100" value="${h(bot.name)}"></label>
      <label>Bot instructions<textarea name="instructions" rows="3" required maxlength="4000">${h(bot.instructions)}</textarea></label>
      <label>Model<select name="modelId" aria-label="Model" disabled><option>Loading models…</option></select></label>
      <div class="form-row">${avatar(bot.name, "bot", botAvatarUrl(bot))}
        <label>Upload avatar<input name="avatar" type="file" accept="image/png,image/jpeg,image/webp"></label></div>
      ${bot.hasAvatar ? '<label class="inline-form"><input name="removeAvatar" type="checkbox">Remove current avatar</label>' : ""}
      <div class="actions"><button type="submit">Save profile</button></div>
    </form></section>
    <section class="settings-section"><h3>Tools</h3>
    <ul class="settings-list">${tools.map((tool) => `<li><label><input type="checkbox" data-tool="${h(tool.name)}" ${tool.enabled ? "checked" : ""}>
      <span><strong>${h(toolTitle(tool.name))}</strong><small>${h(tool.description)}</small></span></label></li>`).join("")}</ul></section>
    ${memoryEnabled ? `<section class="settings-section"><h3>Bot Memory</h3>
      ${capture ? `<label class="inline-form"><input type="checkbox" id="memory-capture" ${capture.enabled ? "checked" : ""}> Learn preferences from my private chats</label>` : ""}
      ${memories.length ? `<ul class="settings-list">${memories.map((item) =>
      `<li class="stacked"><span>${h(item.text)}</span><small>${h([visibility(item), ...(item.pinned ? ["Pinned preference"] : []), ...item.tags].join(" · "))}</small>
        <div class="actions"><button type="button" data-edit-memory="${h(item.id)}">Edit</button>
        <button type="button" data-delete-memory="${h(item.id)}">Delete</button>
        <button type="button" data-memory-history="${h(item.id)}" aria-expanded="false"
          aria-controls="memory-history-${h(item.id)}">Revision history</button></div>
        <div id="memory-history-${h(item.id)}" data-memory-revisions hidden></div></li>`).join("")}</ul>` : '<p class="muted">No saved memories yet.</p>'}
    <form id="memory-form">
      <label>${editing ? "Edit memory" : "New memory"}<textarea name="text" rows="2" required maxlength="1000">${h(editing?.text)}</textarea></label>
      <div class="form-row"><label>Visibility<select name="visibility"><option value="private">Private to me</option>
        <option value="shared" ${editing?.visibility === "shared" ? "selected" : ""}>Bot groups</option></select></label>
      <label>Tags (comma-separated)<input name="tags" value="${h(editing?.tags.join(", "))}" maxlength="334"></label></div>
      <label class="inline-form"><input name="pinned" type="checkbox" ${editing?.pinned ? "checked" : ""}>Pin as a preference</label>
      <div class="actions"><button type="submit">${editing ? "Save changes" : "Save memory"}</button>
      ${editing ? '<button type="button" data-close-memory-edit>Cancel editing</button>' : ""}</div>
    </form></section>` : ""}</div>`);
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
    catch (error) { box.checked = !box.checked; notice(error); }
    finally { box.disabled = false; }
  };
  const captureBox = dialog.querySelector<HTMLInputElement>("#memory-capture");
  if (captureBox) captureBox.onchange = async () => {
    captureBox.disabled = true;
    try { await api(`${path}/memory-capture`, { enabled: captureBox.checked }, "PUT"); }
    catch (error) { captureBox.checked = !captureBox.checked; notice(error); }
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
    void reopen(button.dataset.editMemory).catch(notice);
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
      if (dialog.open && panel.isConnected) panel.textContent = error instanceof Error ? error.message : String(error);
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
      notice(error);
    } finally { button.disabled = false; }
  };
  dialog.querySelector("[data-close-memory-edit]")?.addEventListener("click", () => void reopen().catch(notice));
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

export async function connections(bots: Bot[], groups: Group[], link?: ConnectionLink, previousView?: HTMLElement): Promise<void> {
  const status = link ? await api<ConnectionLinkStatus>(`/api/connections/link/${segment(link.id)}`) : undefined;
  const [toolkits, accounts] = await Promise.all([
    api<ConnectorToolkit[]>("/api/connectors"), api<AppConnection[]>("/api/connections"),
  ]);
  const active = accounts.filter(({ status }) => status === "active");
  const unconfirmed = accounts.filter(({ status, remoteRevocation }) => status === "revoked" && remoteRevocation === "pending");
  const permissions = new Map(await Promise.all(active.map(async ({ id }) =>
    [id, await api<ConnectionGrant[]>(`/api/connections/${segment(id)}/grants`)] as const)));
  if (previousView && (!previousView.isConnected || !previousView.closest("dialog")?.open)) return;
  const dialog = controls("Connected apps", `<div class="sheet-body" data-connection-view>
    <div data-authorization ${link && status ? "" : "hidden"}>${link && status ? authorizationPanel(link, status.status) : ""}</div>
    <form id="connect-toolkit" class="inline-form"><label>Connect an app<select name="toolkit" required>${toolkits.map(({ slug }) =>
      `<option value="${h(slug)}">${h(slug)}</option>`).join("")}</select></label>
      <button type="submit" ${toolkits.length ? "" : "disabled"}>Get authorization link</button></form>
    ${active.length ? active.map((account) => `<section class="settings-section"><div class="desktop-bar"><h3>${h(account.toolkit)}</h3>
      <button type="button" data-disconnect="${h(account.id)}">Disconnect account</button></div>
      <ul class="settings-list">${(permissions.get(account.id) ?? []).map((grant) => `<li><span><strong>${h(grant.tool)}</strong>
        <small>${h(bots.find(({ id }) => id === grant.botId)?.name ?? "Bot")}${grant.groupId ? ` · ${h(groups.find(({ id }) => id === grant.groupId)?.name ?? "Group chat")}` : ""}</small></span>
        <button type="button" data-revoke="${h(account.id)}/${h(grant.id)}">Revoke tool</button></li>`).join("")}</ul>
      ${bots.length ? `<details><summary>Grant Bot tool access</summary><form data-grant="${h(account.id)}">
        <div class="form-row"><label>Bot<select name="botId" required>${choiceOptions(bots)}</select></label>
        <label>Scope<select name="groupId">${choiceOptions(groups, '<option value="">Private</option>')}</select></label></div>
        <label>Tools<select name="tool" required>${(toolkits.find(({ slug }) => slug === account.toolkit)?.tools ?? []).map((tool) =>
          `<option value="${h(tool)}">${h(tool)}</option>`).join("")}</select></label>
        <label>Fixed arguments (JSON, optional)<input name="args" placeholder='{"owner":"team","repo":"example"}'></label>
        <button type="submit">Authorize</button></form></details>` : ""}</section>`).join("") : '<p class="muted">No connected accounts yet.</p>'}
    ${unconfirmed.length ? `<section class="settings-section"><h3>Pending remote revocations</h3>
      <ul class="settings-list">${unconfirmed.map((account) => `<li><strong>${h(account.toolkit)}</strong>
        <button type="button" data-disconnect="${h(account.id)}">Retry remote revocation</button></li>`).join("")}</ul></section>` : ""}</div>`);
  let pending = status?.status === "pending" ? link : undefined;
  const view = $("[data-connection-view]", dialog);
  const authorization = $("[data-authorization]", view);
  const reload = () => connections(bots, groups, pending, view);
  function bindRefresh() {
    const button = authorization.querySelector<HTMLButtonElement>("#refresh-connections");
    if (button) button.onclick = async () => {
      button.disabled = true;
      try { await reload(); }
      catch (error) { if (view.isConnected && dialog.open) notice(error); }
      finally { button.disabled = false; }
    };
  }
  bindRefresh();
  dialog.onclose = () => {
    if (dialog.open) return;
    pending = undefined;
    authorization.replaceChildren();
    dialog.onclose = null;
  };
  const form = $<HTMLFormElement>("#connect-toolkit", dialog);
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const created = await api<ConnectionLink>("/api/connections", { toolkit: formValues(form)("toolkit") });
      if (!view.isConnected || !dialog.open) return;
      pending = created;
      authorization.innerHTML = authorizationPanel(created, "pending");
      authorization.hidden = false;
      bindRefresh();
      $("a", authorization).focus();
    });
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-disconnect], button[data-revoke]")) button.onclick = () => {
    const [account, grant] = (button.dataset.revoke ?? button.dataset.disconnect ?? "").split("/");
    const path = `/api/connections/${segment(account)}${grant ? `/grants/${segment(grant)}` : ""}`;
    button.disabled = true;
    void (async () => {
      let remoteRevocationUnconfirmed = false;
      try {
        await api(path, undefined, "DELETE");
      } catch (error) {
        if (grant || !(error instanceof ChatError) || error.code !== "connection_revoked_locally") throw error;
        remoteRevocationUnconfirmed = true;
      }
      await reload();
      if (remoteRevocationUnconfirmed) notice("Local access was revoked.Composio has not confirmed revocation.");
      else if (!grant) notice("Account disconnected. Remote revocation confirmed.");
    })().catch(notice).finally(() => { button.disabled = false; });
  };
  for (const grant of dialog.querySelectorAll<HTMLFormElement>("form[data-grant]")) grant.onsubmit = (event) => {
    event.preventDefault();
    void submitted(grant, async () => {
      const value = formValues(grant);
      const raw = value("args");
      const fixedArguments: unknown = raw ? JSON.parse(raw) : undefined;
      if (fixedArguments !== undefined && (!fixedArguments || typeof fixedArguments !== "object" || Array.isArray(fixedArguments)
        || Object.values(fixedArguments).some((item) => typeof item !== "string"))) throw new Error("Fixed arguments must be a JSON object with string values.");
      await api(`/api/connections/${segment(grant.dataset.grant!)}`, { botId: value("botId"), tool: value("tool"),
        groupId: value("groupId") || undefined, fixedArguments });
      await reload();
    });
  };
}
