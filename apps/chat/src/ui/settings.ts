import type { AppConnection, AutomationDestination, Bot, BotTool, ConnectionGrant, ConnectionLink, ConnectorToolkit, Conversation, Group, Memory,
  Schedule, ScheduleCadence, ScheduleOccurrence, WebhookRegistration, WebhookRule } from "@hyperbot/contracts";
import { $, api, avatar, choiceOptions, controls, formValues, h, notice, segment, submitted } from "@hyperbot/local-app/view";

export function botAvatarUrl(bot?: Pick<Bot, "id" | "hasAvatar" | "profileVersion">) {
  return bot?.hasAvatar ? `/api/bots/${segment(bot.id)}/avatar?v=${bot.profileVersion ?? 1}` : undefined;
}

async function encodeAvatar(file: File) {
  if (file.size > 8 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
    throw new Error("请选择不超过 8 MB 的 PNG、JPEG 或 WebP 图片。");
  }
  const image = await createImageBitmap(file).catch(() => { throw new Error("无法读取这张图片，请选择其他头像。"); });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const side = Math.min(image.width, image.height);
    canvas.getContext("2d")!.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 96, 96);
    return canvas.toDataURL("image/png").split(",")[1];
  } finally { image.close(); }
}

export async function botSettings(botId: string, memoryEnabled: boolean, onSaved: (bot: Bot) => void, editingId?: string) {
  const path = `/api/bots/${segment(botId)}`;
  const [bot, tools, memories] = await Promise.all([
    api<Bot>(path), api<BotTool[]>(`${path}/tools`), memoryEnabled ? api<Memory[]>(`${path}/memories`) : [],
  ]);
  const reopen = (memoryId?: string) => botSettings(botId, memoryEnabled, onSaved, memoryId);
  const editing = memories.find(({ id }) => id === editingId);
  const visibility = (item: Memory) => item.visibility === "shared" ? "Bot 所在群可用" : "仅自己可用";
  const dialog = controls(`${bot.name}的设置`, `<div class="sheet-body">
    <section class="settings-section"><h3>Bot 资料</h3><form id="bot-profile">
      <label>显示名称<input name="name" required maxlength="100" value="${h(bot.name)}"></label>
      <label>角色指令<textarea name="instructions" rows="3" required maxlength="4000">${h(bot.instructions)}</textarea></label>
      <div class="form-row">${avatar(bot.name, "bot", botAvatarUrl(bot))}
        <label>上传头像<input name="avatar" type="file" accept="image/png,image/jpeg,image/webp"></label></div>
      ${bot.hasAvatar ? '<label class="inline-form"><input name="removeAvatar" type="checkbox">移除当前头像</label>' : ""}
      <div class="actions"><button type="submit">保存资料</button></div>
    </form></section>
    <section class="settings-section"><h3>工具</h3>
    <ul class="settings-list">${tools.map((tool) => `<li><label><input type="checkbox" data-tool="${h(tool.name)}" ${tool.enabled ? "checked" : ""}>
      <span><strong>${h(toolTitle(tool.name))}</strong><small>${h(tool.description)}</small></span></label></li>`).join("")}</ul></section>
    ${memoryEnabled ? `<section class="settings-section"><h3>Bot 记忆</h3>${memories.length ? `<ul class="settings-list">${memories.map((item) =>
      `<li class="stacked"><span>${h(item.text)}</span><small>${h([visibility(item), ...(item.pinned ? ["常用偏好"] : []), ...item.tags].join(" · "))}</small>
        <div class="actions"><button type="button" data-edit-memory="${h(item.id)}">编辑</button>
        <button type="button" data-delete-memory="${h(item.id)}">删除</button></div></li>`).join("")}</ul>` : '<p class="muted">还没有保存的记忆。</p>'}
    <form id="memory-form">
      <label>${editing ? "编辑记忆" : "新记忆"}<textarea name="text" rows="2" required maxlength="1000">${h(editing?.text)}</textarea></label>
      <div class="form-row"><label>可见范围<select name="visibility"><option value="private">仅自己可用</option>
        <option value="shared" ${editing?.visibility === "shared" ? "selected" : ""}>Bot 所在群可用</option></select></label>
      <label>标签（逗号分隔）<input name="tags" value="${h(editing?.tags.join(", "))}" maxlength="334"></label></div>
      <label class="inline-form"><input name="pinned" type="checkbox" ${editing?.pinned ? "checked" : ""}>设为常用偏好</label>
      <div class="actions"><button type="submit">${editing ? "保存修改" : "保存记忆"}</button>
      ${editing ? '<button type="button" data-close-memory-edit>取消编辑</button>' : ""}</div>
    </form></section>` : ""}</div>`);
  const profile = $<HTMLFormElement>("#bot-profile", dialog);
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
      const picked = file.files?.[0];
      const avatar = picked ? await encodeAvatar(picked) : removeAvatar?.checked ? null : undefined;
      const updated = await api<Bot>(path, {
        name: value("name"), instructions: value("instructions"), avatar, expectedVersion: bot.profileVersion,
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
  const form = dialog.querySelector<HTMLFormElement>("#memory-form");
  if (!form) return;
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const field = formValues(form);
      const data = {
        text: field("text"), visibility: field("visibility"), pinned: new FormData(form).has("pinned"),
        tags: field("tags").split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
      };
      if (editing) await api(`${path}/memories/${segment(editing.id)}`, { ...data, expectedVersion: editing.version }, "PATCH");
      else await api(`${path}/memories`, data);
      await reopen();
    });
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-edit-memory]")) button.onclick = () =>
    void reopen(button.dataset.editMemory).catch(notice);
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-delete-memory]")) button.onclick = () =>
    void api(`${path}/memories/${segment(button.dataset.deleteMemory!)}`, undefined, "DELETE")
      .then(() => reopen()).catch(notice);
  dialog.querySelector("[data-close-memory-edit]")?.addEventListener("click", () => void reopen().catch(notice));
  if (editing) form.querySelector("textarea")?.focus();
}

function toolTitle(tool: string) {
  const names: Record<string, string> = {
    computer_view: "查看电脑画面", computer_input: "操作电脑", computer_request_takeover: "请求人工接管",
    computer_export_file: "将电脑文件保存为产物", computer_stage_artifact: "将任务附件复制到电脑",
    ask_user: "向用户提问", save_text_artifact: "交付文本文件", get_utc_time: "查询 UTC 时间",
    propose_bot_memory: "请求保存记忆",
  };
  return names[tool] ?? tool;
}

export async function automations(bots: Bot[], groups: Group[], features: readonly string[], registration?: WebhookRegistration) {
  const schedulesEnabled = features.includes("schedules");
  const webhooksEnabled = features.includes("webhooks");
  const [schedules, hooks] = await Promise.all([
    schedulesEnabled ? api<Schedule[]>("/api/schedules") : [],
    webhooksEnabled ? api<WebhookRule[]>("/api/webhooks") : [],
  ]);
  const botOptions = choiceOptions(bots, '<option value="">选择 Bot</option>');
  const destinationOptions = (conversations: Conversation[] = []) => choiceOptions([
    ...conversations.map(({ id }, index) => ({ id: `private:${id}`, name: `私聊会话 ${conversations.length - index}` })),
    ...groups.map(({ id, name }) => ({ id: `group:${id}`, name })),
  ], '<option value="">仅保存任务结果</option>');
  const botName = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "Bot";
  const destination = ({ groupId, conversationId }: Schedule | WebhookRule) =>
    conversationId ? "私聊会话" : groupId ? groups.find(({ id }) => id === groupId)?.name ?? "群聊" : "任务结果";
  const common = `<label>名称<input name="name" required maxlength="100"></label>
    <div class="form-row"><label>执行 Bot<select name="botId" required>${botOptions}</select></label>
    <label>投递到<select name="destination">${destinationOptions()}</select></label></div>
    <label>任务指令<textarea name="instruction" rows="3" required maxlength="4000"></textarea></label>`;
  const dialog = controls("自动化", `<div class="sheet-body">
    ${registration ? `<section class="action-card"><h3>Webhook 已创建</h3><label>接收路径<input value="/v1/hooks/${h(registration.rule.id)}" readonly></label>
      <label>签名密钥，仅显示一次<input value="${h(registration.secret)}" readonly></label></section>` : ""}
    ${schedulesEnabled ? `<section class="settings-section"><h3>定时任务</h3>
    ${schedules.length ? `<ul class="settings-list">${schedules.map((schedule) => `<li class="stacked"><strong>${h(schedule.name)}</strong>
      <small>${h(botName(schedule.botId))} · ${h(destination(schedule))} · ${schedule.enabled ? h(localSchedule(schedule)) : "暂停"}</small>
      <div class="actions"><button type="button" data-schedule="${h(schedule.id)}" data-mode="toggle" data-enabled="${schedule.enabled}">
        ${schedule.enabled ? "暂停" : "恢复"}</button><button type="button" data-schedule="${h(schedule.id)}" data-mode="run">立即运行</button>
        <button type="button" data-schedule="${h(schedule.id)}" data-mode="history">运行记录</button></div>
      <div class="history" data-history="${h(schedule.id)}" hidden></div></li>`).join("")}</ul>` : '<p class="muted">还没有定时任务。</p>'}
    ${bots.length ? `<details><summary>新建定时任务</summary><form id="new-schedule">${common}
      <div class="form-row"><label>开始时间<input name="startAtLocal" type="datetime-local" required></label>
      <label>时区<input name="timeZone" required value="${h(Intl.DateTimeFormat().resolvedOptions().timeZone)}"></label></div>
      <label>重复<select name="cadence"><option value="once">一次</option><option value="daily">每天</option><option value="weekdays">工作日</option>
        <option value="weekly">每周</option></select></label><button type="submit" class="primary">创建日程</button></form></details>` : ""}</section>` : ""}
    ${webhooksEnabled ? `<section class="settings-section"><h3>Webhook</h3>${hooks.length ? `<ul class="settings-list">${hooks.map((hook) => `<li class="stacked">
      <strong>${h(hook.name)}</strong><small>${h(botName(hook.botId))} · ${h(destination(hook))} · ${hook.enabled ? "启用" : "停用"}</small>
      <code>/v1/hooks/${h(hook.id)}</code>${hook.enabled ? `<button type="button" data-disable-hook="${h(hook.id)}">停用</button>` : ""}</li>`).join("")}</ul>`
      : '<p class="muted">还没有 Webhook。</p>'}
      ${bots.length ? `<details><summary>新建 Webhook</summary><form id="new-hook">${common}
        <label>允许注入的字段，用逗号分隔<input name="payload" placeholder="event, title, url"></label>
        <button type="submit" class="primary">创建 Webhook</button></form></details>` : ""}</section>` : ""}</div>`);

  function bindDestinations(form: HTMLFormElement | null) {
    if (!form || !features.includes("automation-private-destination")) return;
    const bot = $<HTMLSelectElement>('select[name="botId"]', form);
    const target = $<HTMLSelectElement>('select[name="destination"]', form);
    let revision = 0;
    bot.onchange = async () => {
      const current = ++revision;
      const group = target.value.startsWith("group:") ? target.value : "";
      target.innerHTML = destinationOptions();
      target.value = group;
      if (!bot.value) return;
      try {
        const conversations = await api<Conversation[]>(`/api/bots/${segment(bot.value)}/conversations`);
        if (current !== revision || !form.isConnected) return;
        const previous = target.value;
        target.innerHTML = destinationOptions(conversations);
        target.value = previous;
      } catch (error) {
        if (current === revision && form.isConnected) notice(error);
      }
    };
  }

  function deliveryTarget(value: string): AutomationDestination {
    if (value.startsWith("private:")) return { conversationId: value.slice("private:".length) };
    if (value.startsWith("group:")) return { groupId: value.slice("group:".length) };
    return {};
  }

  const scheduleForm = dialog.querySelector<HTMLFormElement>("#new-schedule");
  bindDestinations(scheduleForm);
  if (scheduleForm) scheduleForm.onsubmit = (event) => {
    event.preventDefault();
    void submitted(scheduleForm, async () => {
      const value = formValues(scheduleForm);
      await api("/api/schedules", {
        name: value("name"), botId: value("botId"), ...deliveryTarget(value("destination")), instruction: value("instruction"),
        startAtLocal: value("startAtLocal"), timeZone: value("timeZone"), cadence: value("cadence") as ScheduleCadence,
      });
      await automations(bots, groups, features);
    });
  };
  const hookForm = dialog.querySelector<HTMLFormElement>("#new-hook");
  bindDestinations(hookForm);
  if (hookForm) hookForm.onsubmit = (event) => {
    event.preventDefault();
    void submitted(hookForm, async () => {
      const value = formValues(hookForm);
      const result = await api<WebhookRegistration>("/api/webhooks", {
        name: value("name"), botId: value("botId"), ...deliveryTarget(value("destination")), instruction: value("instruction"),
        payloadFields: value("payload").split(",").map((field) => field.trim()).filter(Boolean),
      });
      await automations(bots, groups, features, result);
    });
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-schedule]")) button.onclick = async () => {
    button.disabled = true;
    const id = button.dataset.schedule!;
    const path = `/api/schedules/${segment(id)}`;
    try {
      if (button.dataset.mode === "toggle") {
        await api(path, { enabled: button.dataset.enabled !== "true" }, "PUT");
        await automations(bots, groups, features);
      } else {
        if (button.dataset.mode === "run") await api(`${path}/run`, { key: crypto.randomUUID() });
        const history = await api<ScheduleOccurrence[]>(`${path}/history`);
        const slot = [...dialog.querySelectorAll<HTMLElement>("[data-history]")].find(({ dataset }) => dataset.history === id);
        if (slot) {
          slot.hidden = false;
          slot.innerHTML = history.length ? history.slice(0, 6).map((item) => `<p>${h(new Date(item.scheduledAt).toLocaleString())} ·
            ${h(occurrence(item.status))}${item.runId ? ` <button type="button" data-cmd="open-action" data-id="${h(item.runId)}">打开任务</button>` : ""}</p>`).join("")
            : "<p>还没有运行记录。</p>";
        }
      }
    } catch (error) { notice(error); }
    finally { button.disabled = false; }
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-disable-hook]")) button.onclick = () =>
    void api(`/api/webhooks/${segment(button.dataset.disableHook!)}`, undefined, "DELETE")
      .then(() => automations(bots, groups, features)).catch(notice);
}

function localSchedule(schedule: Schedule) {
  if (!schedule.nextRunAt) return "没有下一次执行";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short", timeZone: schedule.timeZone })
    .format(new Date(schedule.nextRunAt)) + " " + schedule.timeZone;
}

function occurrence(status: ScheduleOccurrence["status"]) {
  return { enqueued: "已触发", missed: "错过执行", busy: "已有任务在运行", authorization_revoked: "授权已撤销",
    capability_unavailable: "投递所需能力已关闭" }[status];
}

export async function connections(bots: Bot[], groups: Group[], link?: ConnectionLink) {
  const [toolkits, accounts] = await Promise.all([api<ConnectorToolkit[]>("/api/connectors"), api<AppConnection[]>("/api/connections")]);
  const active = accounts.filter(({ status }) => status === "active");
  const permissions = new Map(await Promise.all(active.map(async ({ id }) =>
    [id, await api<ConnectionGrant[]>(`/api/connections/${segment(id)}/grants`)] as const)));
  const safeLink = link ? new URL(link.url) : null;
  const dialog = controls("已连接应用", `<div class="sheet-body">
    ${safeLink?.protocol === "https:" ? `<section class="action-card"><h3>应用授权</h3>
      <a class="button primary" href="${h(safeLink.href)}" target="_blank" rel="noopener noreferrer">打开授权页面</a>
      <button id="refresh-connections" type="button">授权后刷新</button></section>` : ""}
    <form id="connect-toolkit" class="inline-form"><label>连接应用<select name="toolkit" required>${toolkits.map(({ slug }) =>
      `<option value="${h(slug)}">${h(slug)}</option>`).join("")}</select></label>
      <button type="submit" ${toolkits.length ? "" : "disabled"}>获取授权链接</button></form>
    ${active.length ? active.map((account) => `<section class="settings-section"><div class="desktop-bar"><h3>${h(account.toolkit)}</h3>
      <button type="button" data-disconnect="${h(account.id)}">撤销账号</button></div>
      <ul class="settings-list">${(permissions.get(account.id) ?? []).map((grant) => `<li><span><strong>${h(grant.tool)}</strong>
        <small>${h(bots.find(({ id }) => id === grant.botId)?.name ?? "Bot")}${grant.groupId ? ` · ${h(groups.find(({ id }) => id === grant.groupId)?.name ?? "群聊")}` : ""}</small></span>
        <button type="button" data-revoke="${h(account.id)}/${h(grant.id)}">撤销工具</button></li>`).join("")}</ul>
      ${bots.length ? `<details><summary>向 Bot 授权工具</summary><form data-grant="${h(account.id)}">
        <div class="form-row"><label>Bot<select name="botId" required>${choiceOptions(bots)}</select></label>
        <label>作用范围<select name="groupId">${choiceOptions(groups, '<option value="">私有</option>')}</select></label></div>
        <label>工具<select name="tool" required>${(toolkits.find(({ slug }) => slug === account.toolkit)?.tools ?? []).map((tool) =>
          `<option value="${h(tool)}">${h(tool)}</option>`).join("")}</select></label>
        <label>固定参数（JSON，可选）<input name="args" placeholder='{"owner":"team","repo":"example"}'></label>
        <button type="submit">授权</button></form></details>` : ""}</section>`).join("") : '<p class="muted">还没有已授权账号。</p>'}</div>`);
  const form = $<HTMLFormElement>("#connect-toolkit");
  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const created = await api<ConnectionLink>("/api/connections", { toolkit: formValues(form)("toolkit") });
      await connections(bots, groups, created);
    });
  };
  dialog.querySelector("#refresh-connections")?.addEventListener("click", () => void connections(bots, groups).catch(notice));
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-disconnect], button[data-revoke]")) button.onclick = () => {
    const [account, grant] = (button.dataset.revoke ?? button.dataset.disconnect ?? "").split("/");
    const path = `/api/connections/${segment(account)}${grant ? `/grants/${segment(grant)}` : ""}`;
    void api(path, undefined, "DELETE").then(() => connections(bots, groups)).catch(notice);
  };
  for (const grant of dialog.querySelectorAll<HTMLFormElement>("form[data-grant]")) grant.onsubmit = (event) => {
    event.preventDefault();
    void submitted(grant, async () => {
      const value = formValues(grant);
      const raw = value("args");
      const fixedArguments: unknown = raw ? JSON.parse(raw) : undefined;
      if (fixedArguments !== undefined && (!fixedArguments || typeof fixedArguments !== "object" || Array.isArray(fixedArguments)
        || Object.values(fixedArguments).some((item) => typeof item !== "string"))) throw new Error("固定参数应为 JSON 对象，每个值使用字符串。");
      await api(`/api/connections/${segment(grant.dataset.grant!)}`, { botId: value("botId"), tool: value("tool"),
        groupId: value("groupId") || undefined, fixedArguments });
      await connections(bots, groups);
    });
  };
}
