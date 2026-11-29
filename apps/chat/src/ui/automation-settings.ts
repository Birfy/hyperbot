import type { AppConnection, AutomationDelivery, AutomationDestination, AutomationDestinations, AutomationLatestResult, Bot, ConnectorToolkit, ConnectorTrigger, ConnectorTriggerSpec, Conversation,
  Group, GroupMember, ResultDelivery, RunFailureStage, RunState, Schedule, ScheduleCadence, ScheduleOccurrence, ScheduleSpec, WebhookAuthentication, WebhookCreation,
  WebhookRule, WebhookSpec } from "@hyperbot/contracts";
import { failure, failureStageName } from "@hyperbot/local-app/actions";
import { $, api, ChatError, choiceOptions, controls, formValues, h, labels, notice, privateConversationLabel, segment, submitted } from "@hyperbot/local-app/view";

type WebhookDialogReceipt = { id: string; authentication?: WebhookAuthentication } &
  ({ secret: string; rotated?: true } | { replayed: true; enabled: boolean });
type AutomationActions = {
  createConnectorTrigger(spec: ConnectorTriggerSpec, reload: () => Promise<void>): Promise<void>;
  createSchedule(spec: ScheduleSpec, reload: () => Promise<void>): Promise<void>;
  runSchedule(id: string): Promise<ScheduleOccurrence>;
  createWebhook(spec: WebhookSpec, reveal: (result: WebhookCreation) => Promise<void>): Promise<void>;
};

function webhookReceipt(issued: WebhookDialogReceipt) {
  const replayed = "replayed" in issued;
  const heading = replayed ? "已找回 Webhook" : issued.rotated ? "Webhook 密钥已轮换" : "Webhook 已创建";
  return `<section class="action-card"><h3 tabindex="-1">${heading}</h3>
    <label>接收路径<input value="/v1/hooks/${h(issued.id)}" readonly></label>
    ${replayed ? `<p>${issued.enabled ? "如果未收到原凭据，可在此规则中轮换密钥。旧凭据将失效。" : "此规则已停用。"}</p>` : `
    <label>${issued.authentication === "bearer" ? "访问令牌" : "签名密钥"}，仅显示一次<input value="${h(issued.secret)}" readonly></label>
    ${issued.authentication === "bearer" ? "<p>在 Authorization 请求头中发送 Bearer 和令牌，并填写 X-Hyperbot-Event-Id。</p>" : ""}`}
    <div data-rule-list-error hidden><p role="status">${replayed ? "已找回规则。暂时无法刷新规则列表。" : "凭据已签发。暂时无法刷新规则列表。"}</p>
      <button type="button" data-refresh-rules>刷新自动化列表</button></div></section>`;
}

export async function automations(bots: Bot[], groups: Group[], features: readonly string[],
                                  actions: AutomationActions, issued?: WebhookDialogReceipt,
                                  previousView?: HTMLElement): Promise<void> {
  const schedulesEnabled = features.includes("schedules");
  const webhooksEnabled = features.includes("webhooks");
  const bearerEnabled = features.includes("webhook-bearer");
  const connectorsEnabled = features.includes("connector-triggers");
  const authorizedDestinations = features.includes("automation-destination-options");
  const [schedules, hooks, triggers, accounts, toolkits] = await Promise.all([
    schedulesEnabled ? api<Schedule[]>("/api/schedules") : [],
    webhooksEnabled ? api<WebhookRule[]>("/api/webhooks") : [],
    connectorsEnabled ? api<ConnectorTrigger[]>("/api/connector-triggers") : [],
    connectorsEnabled ? api<AppConnection[]>("/api/connections") : [],
    connectorsEnabled ? api<ConnectorToolkit[]>("/api/connectors") : [],
  ]);
  if (previousView && (!previousView.isConnected || !previousView.closest("dialog")?.open)) return;
  const triggerChoices = (toolkit: string) => toolkits.find(({ slug }) => slug === toolkit)?.triggers ?? [];
  const triggerAccounts = accounts.filter(({ status, toolkit }) => status === "active" && triggerChoices(toolkit).length > 0);
  const botOptions = choiceOptions(bots, '<option value="">选择 Bot</option>');
  const destinationOptions = (conversations: Conversation[] = [], eligibleGroups: Group[] = authorizedDestinations ? [] : groups) => choiceOptions([
    ...conversations.map(({ id, preview }) => ({ id: `private:${id}`, name: privateConversationLabel(id, preview) })),
    ...eligibleGroups.map(({ id, name }) => ({ id: `group:${id}`, name })),
  ], '<option value="">仅保存任务结果</option>');
  const botName = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "Bot";
  type Rule = Schedule | WebhookRule | ConnectorTrigger;
  const destination = ({ groupId, conversationId, handoffBotId, conversationPreview }: Rule) => {
    const channel = conversationId ? privateConversationLabel(conversationId, conversationPreview)
      : groupId ? groups.find(({ id }) => id === groupId)?.name ?? "群聊" : "任务结果";
    return handoffBotId ? `${channel} · 接手 Bot ${botName(handoffBotId)}` : channel;
  };
  const privateLink = ({ botId, conversationId, conversationPreview }: Rule) => conversationId && conversationPreview !== undefined
    ? `<button type="button" data-cmd="open-private-conversation" data-id="${h(botId)}"
        data-conversation="${h(conversationId)}">打开投递私聊</button>` : "";
  const emptyHandoff = '<option value="">不接力</option>';
  const common = `<label>名称<input name="name" required maxlength="100"></label>
    <div class="form-row"><label>执行 Bot<select name="botId" required>${botOptions}</select></label>
    <label>投递到<select name="destination">${destinationOptions()}</select></label></div>
    ${features.includes("bot-handoff") ? `<label data-handoff hidden>接手 Bot<select name="handoffBotId">${emptyHandoff}</select></label>` : ""}
    <label>任务指令<textarea name="instruction" rows="3" required maxlength="4000"></textarea></label>`;
  const payload = '<label>允许注入的字段，用逗号分隔<input name="payload" placeholder="event, title, url"></label>';
  const dialog = controls("自动化", `<div class="sheet-body" data-automation-view>
    <div data-webhook-receipt ${issued ? "" : "hidden"}>${issued ? webhookReceipt(issued) : ""}</div>
    ${schedulesEnabled ? `<section class="settings-section"><h3>定时任务</h3>
    ${schedules.length ? `<ul class="settings-list">${schedules.map((schedule) => `<li class="stacked"><strong>${h(schedule.name)}</strong>
      <small>${h(botName(schedule.botId))} · ${h(destination(schedule))} · ${schedule.enabled ? h(localSchedule(schedule)) : "暂停"}</small>
      ${latestSummary(schedule.latestResult)}
      <div class="actions"><button type="button" data-schedule="${h(schedule.id)}" data-mode="toggle" data-enabled="${schedule.enabled}">
        ${schedule.enabled ? "暂停" : "恢复"}</button><button type="button" data-schedule="${h(schedule.id)}" data-mode="run">立即运行</button>
        <button type="button" data-schedule="${h(schedule.id)}" data-mode="history">运行记录</button>${privateLink(schedule)}</div>
      <div class="history" hidden></div></li>`).join("")}</ul>` : '<p class="muted">还没有定时任务。</p>'}
    ${bots.length ? `<details><summary>新建定时任务</summary><form id="new-schedule">${common}
      <div class="form-row"><label>开始时间<input name="startAtLocal" type="datetime-local" required></label>
      <label>时区<input name="timeZone" required value="${h(Intl.DateTimeFormat().resolvedOptions().timeZone)}"></label></div>
      <label>重复<select name="cadence"><option value="once">一次</option><option value="daily">每天</option><option value="weekdays">工作日</option>
        <option value="weekly">每周</option></select></label><button type="submit" class="primary">创建日程</button></form></details>` : ""}</section>` : ""}
    ${webhooksEnabled ? `<section class="settings-section"><h3>Webhook</h3>${hooks.length ? `<ul class="settings-list">${hooks.map((hook) => `<li class="stacked">
      <strong>${h(hook.name)}</strong><small>${h(botName(hook.botId))} · ${h(destination(hook))} · ${hook.authentication === "bearer" ? "Bearer" : "HMAC"} · ${hook.enabled ? "启用" : "停用"}</small>
      <code>/v1/hooks/${h(hook.id)}</code>${latestSummary(hook.latestResult)}<div class="actions">
        <button type="button" data-event-history="webhooks" data-id="${h(hook.id)}">运行记录</button>${privateLink(hook)}
        ${hook.enabled ? `<button type="button" data-disable-event="webhooks" data-id="${h(hook.id)}">停用</button>` : ""}</div>
      ${hook.enabled ? `<details><summary>${hook.authentication === "bearer" ? "轮换访问令牌" : "轮换签名密钥"}</summary>
        <p>${hook.authentication === "bearer" ? "轮换后，调用方须在 Authorization 请求头使用新令牌。" : "轮换后，调用方须使用新密钥签名。"}</p>
        <button type="button" data-rotate-hook="${h(hook.id)}">轮换并停用旧密钥</button></details>` : ""}
      <div class="history" hidden></div></li>`).join("")}</ul>`
      : '<p class="muted">还没有 Webhook。</p>'}
      ${bots.length ? `<details><summary>新建 Webhook</summary><form id="new-hook">${common}${payload}
        ${bearerEnabled ? `<label>鉴权方式<select name="authentication"><option value="bearer">Bearer 令牌</option>
          <option value="hmac-sha256">HMAC-SHA256 签名</option></select></label>` : ""}
        <button type="submit" class="primary">创建 Webhook</button></form></details>` : ""}</section>` : ""}
    ${connectorsEnabled ? `<section class="settings-section"><h3>Composio 应用事件</h3>
      ${triggers.length ? `<ul class="settings-list">${triggers.map((trigger) => `<li class="stacked"><strong>${h(trigger.name)}</strong>
        <small>${h(botName(trigger.botId))} · ${h(destination(trigger))} · ${trigger.enabled ? "启用" : "停用"}</small><code>${h(trigger.trigger)}</code>
        ${latestSummary(trigger.latestResult)}
        <div class="actions"><button type="button" data-event-history="connector-triggers" data-id="${h(trigger.id)}">运行记录</button>${privateLink(trigger)}
          ${trigger.enabled || trigger.remoteDisable === "pending" ? `<button type="button" data-disable-event="connector-triggers"
            data-id="${h(trigger.id)}">${trigger.enabled ? "停用" : "重试远端停用"}</button>` : ""}</div>
        ${trigger.remoteDisable === "pending" ? '<small>本地已停用，等待 Composio 确认。</small>' : ""}
        <div class="history" hidden></div></li>`).join("")}</ul>` : '<p class="muted">还没有应用事件规则。</p>'}
      ${triggerAccounts.length && bots.length ? `<details><summary>订阅应用事件</summary><form id="new-trigger">
        <label>授权账号<select name="connectionId" required>${choiceOptions(triggerAccounts.map(({ id, toolkit }) => ({
          id, name: `${toolkit} · ${id.slice(0, 8)}`,
        })), '<option value="">选择账号</option>')}</select></label>
        <label>事件类型<select name="trigger" required><option value="">选择事件类型</option></select></label>
        <label>事件配置（JSON）<textarea name="triggerConfig" rows="2" placeholder='{"owner":"team","repo":"example"}'></textarea></label>
        ${common}${payload}<button type="submit" class="primary">订阅事件</button></form></details>` : ""}
      ${!triggerAccounts.length ? '<p class="muted">在「已连接应用」授权支持事件订阅的账号后，可创建规则。</p>' : ""}</section>` : ""}
    </div>`);

  const view = $("[data-automation-view]", dialog);
  const receipt = $("[data-webhook-receipt]", view);
  const active = () => dialog.open && view.isConnected;
  const reload = (webhook?: WebhookDialogReceipt) => automations(bots, groups, features, actions, webhook, view);
  dialog.onclose = () => {
    if (dialog.open) return;
    receipt.replaceChildren();
    dialog.onclose = null;
  };
  if (issued) $("h3", receipt).focus();

  async function revealWebhook(webhook: WebhookDialogReceipt) {
    if (!active()) return;
    receipt.innerHTML = webhookReceipt(webhook);
    receipt.hidden = false;
    $("h3", receipt).focus();
    const warning = $("[data-rule-list-error]", receipt);
    const refresh = $<HTMLButtonElement>("[data-refresh-rules]", warning);
    const retry = async () => {
      refresh.disabled = true;
      try { await reload(webhook); }
      catch { if (active() && warning.isConnected) warning.hidden = false; }
      finally { refresh.disabled = false; }
    };
    refresh.onclick = () => void retry();
    await retry();
  }

  function bindDestinations(form: HTMLFormElement | null) {
    if (!form) return;
    const bot = $<HTMLSelectElement>('select[name="botId"]', form);
    const target = $<HTMLSelectElement>('select[name="destination"]', form);
    const handoffField = form.querySelector<HTMLElement>("[data-handoff]");
    const submit = $<HTMLButtonElement>('button[type="submit"]', form);
    let revision = 0;
    let handoffRevision = 0;
    let destinations: AutomationDestinations | undefined;
    if (authorizedDestinations) target.disabled = true;
    async function refreshHandoff() {
      if (!handoffField) return;
      const current = ++handoffRevision;
      const selection = $<HTMLSelectElement>("select", handoffField);
      const previous = selection.value;
      const value = target.value;
      selection.innerHTML = emptyHandoff;
      handoffField.hidden = true;
      if (!bot.value || !value.startsWith("group:")) return;
      try {
        const groupId = value.slice("group:".length);
        const candidates = authorizedDestinations ? destinations?.groups.find(({ id }) => id === groupId)?.handoffBots ?? []
          : (await api<GroupMember[]>(`/api/groups/${segment(groupId)}/members`)).filter(({ kind, id }) => kind === "bot" && id !== bot.value);
        if (current !== handoffRevision || !form?.isConnected) return;
        if (!candidates.length) return;
        selection.innerHTML = choiceOptions(candidates, emptyHandoff);
        if (candidates.some(({ id }) => id === previous)) selection.value = previous;
        handoffField.hidden = false;
      } catch (error) {
        if (current === handoffRevision && form?.isConnected) notice(error);
      }
    }
    target.onchange = () => void refreshHandoff();
    bot.onchange = async () => {
      const current = ++revision;
      const group = target.value.startsWith("group:") ? target.value : "";
      if (authorizedDestinations) {
        destinations = undefined;
        target.innerHTML = bot.value ? '<option value="">正在读取投递位置…</option>' : destinationOptions();
        target.disabled = true;
        submit.disabled = !!bot.value;
        void refreshHandoff();
        if (!bot.value) return;
        try {
          const options = await api<AutomationDestinations>(`/api/bots/${segment(bot.value)}/automation-destinations`);
          if (current !== revision || !form.isConnected) return;
          destinations = options;
          target.innerHTML = destinationOptions(options.conversations, options.groups);
          if (options.groups.some(({ id }) => `group:${id}` === group)) target.value = group;
          target.disabled = false;
          void refreshHandoff();
        } catch (error) {
          if (current !== revision || !form.isConnected) return;
          target.innerHTML = destinationOptions();
          target.disabled = false;
          notice(error);
        } finally {
          if (current === revision && form.isConnected) submit.disabled = false;
        }
        return;
      }
      target.innerHTML = destinationOptions();
      target.value = group;
      void refreshHandoff();
      if (!bot.value || !features.includes("automation-private-destination")) return;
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

  function deliveryTarget(value: ReturnType<typeof formValues>): AutomationDestination {
    const dest = value("destination");
    if (dest.startsWith("private:")) return { conversationId: dest.slice("private:".length) };
    if (dest.startsWith("group:")) return { groupId: dest.slice("group:".length), handoffBotId: value("handoffBotId") || undefined };
    return {};
  }

  const inputFields = (value: ReturnType<typeof formValues>) => ({
    name: value("name"), botId: value("botId"), ...deliveryTarget(value), instruction: value("instruction"),
  });
  const payloadFields = (input: string) => input.split(/[,，]/).map((field) => field.trim()).filter(Boolean);
  const scheduleForm = dialog.querySelector<HTMLFormElement>("#new-schedule");
  bindDestinations(scheduleForm);
  if (scheduleForm) scheduleForm.onsubmit = (event) => {
    event.preventDefault();
    void submitted(scheduleForm, async () => {
      const value = formValues(scheduleForm);
      await actions.createSchedule({
        ...inputFields(value),
        startAtLocal: value("startAtLocal"), timeZone: value("timeZone"), cadence: value("cadence") as ScheduleCadence,
      }, reload);
    });
  };
  const hookForm = dialog.querySelector<HTMLFormElement>("#new-hook");
  bindDestinations(hookForm);
  if (hookForm) hookForm.onsubmit = (event) => {
    event.preventDefault();
    void submitted(hookForm, async () => {
      const value = formValues(hookForm);
      const authentication = value("authentication") as WebhookAuthentication;
      await actions.createWebhook({
        ...inputFields(value), payloadFields: payloadFields(value("payload")),
        ...(bearerEnabled ? { authentication } : {}),
      }, async (result) => {
        hookForm.reset();
        const creation = hookForm.closest("details");
        if (creation) creation.open = false;
        const { id, authentication, enabled } = result.rule;
        await revealWebhook("replayed" in result ? { id, authentication, replayed: true, enabled }
          : { id, authentication, secret: result.secret });
      });
    });
  };
  const triggerForm = dialog.querySelector<HTMLFormElement>("#new-trigger");
  bindDestinations(triggerForm);
  if (triggerForm) {
    const account = $<HTMLSelectElement>('select[name="connectionId"]', triggerForm);
    const trigger = $<HTMLSelectElement>('select[name="trigger"]', triggerForm);
    account.onchange = () => {
      const selected = triggerAccounts.find(({ id }) => id === account.value);
      const choices = selected ? triggerChoices(selected.toolkit) : [];
      trigger.innerHTML = choiceOptions(choices.map((name) => ({ id: name, name })), '<option value="">选择事件类型</option>');
    };
    triggerForm.onsubmit = (event) => {
      event.preventDefault();
      void submitted(triggerForm, async () => {
        const value = formValues(triggerForm);
        const triggerConfig = jsonObject(value("triggerConfig"), "事件配置应为 JSON 对象。");
        await actions.createConnectorTrigger({
          ...inputFields(value), connectionId: value("connectionId"), trigger: value("trigger"),
          triggerConfig, payloadFields: payloadFields(value("payload")),
        }, reload);
      });
    };
  }
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-schedule]")) button.onclick = async () => {
    button.disabled = true;
    const id = button.dataset.schedule!;
    const path = `/api/schedules/${segment(id)}`;
    try {
      if (button.dataset.mode === "toggle") {
        await api(path, { enabled: button.dataset.enabled !== "true" }, "PUT");
        await reload();
      } else {
        const receipt = button.dataset.mode === "run" ? await actions.runSchedule(id) : undefined;
        await showAutomationHistory(button, async () => {
          const history = await api<ScheduleOccurrence[]>(`${path}/history`).catch((error: unknown) => {
            if (!receipt) throw error;
            if (button.isConnected) notice("本次运行已提交。暂时无法读取运行记录。");
            return [receipt];
          });
          return history.map((item) => ({
            at: item.scheduledAt, label: item.runState ? runOutcome(item.runState, item.replyDeliveryStatus) : occurrence(item.status),
            runId: item.runId, runAttempt: item.runAttempt, error: item.runError, failureStage: item.failureStage, canRetry: item.canRetry,
          }));
        });
      }
    } catch (error) { notice(error); }
    finally { button.disabled = false; }
  };
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("button[data-event-history], button[data-disable-event], button[data-rotate-hook]")) {
    let rotation: { key: string; replacement: string } | undefined;
    button.onclick = async () => {
      button.disabled = true;
      try {
        const { disableEvent, eventHistory, id, rotateHook } = button.dataset;
        if (rotateHook) {
          if (features.includes("webhook-rotation-idempotency")) {
            rotation ??= {
              key: crypto.randomUUID(),
              replacement: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join(""),
            };
          }
          const { secret } = await api<{ secret: string }>(`/api/webhooks/${segment(rotateHook)}/rotate-secret`, rotation, "POST");
          rotation = undefined;
          const confirmation = button.closest("details");
          if (confirmation) confirmation.open = false;
          await revealWebhook({ id: rotateHook, secret, rotated: true,
            authentication: hooks.find(({ id }) => id === rotateHook)?.authentication });
        } else if (disableEvent) {
          try {
            await api(`/api/${disableEvent}/${segment(id!)}`, undefined, "DELETE");
          } catch (error) {
            if (!(error instanceof ChatError) || error.code !== "connector_trigger_disabled_locally") throw error;
          }
          await reload();
        } else {
          await showAutomationHistory(button, async () => (await api<AutomationDelivery[]>(`/api/${eventHistory}/${segment(id!)}/history`)).map((item) => ({
            at: item.acceptedAt, eventId: item.eventId, label: runOutcome(item.runState, item.replyDeliveryStatus),
            runId: item.runId, error: item.runError, runAttempt: item.runAttempt, canRetry: item.canRetry, failureStage: item.failureStage,
          })));
        }
      } catch (error) {
        if (error instanceof ChatError && error.status >= 400 && error.status < 500
          && error.status !== 408 && error.status !== 429) rotation = undefined;
        notice(error);
      } finally { button.disabled = false; }
    };
  }
}

function jsonObject(source: string, message: string): Record<string, unknown> {
  let value: unknown;
  try { value = source ? JSON.parse(source) : {}; } catch { throw new Error(message); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

type HistoryRow = {
  at: string; eventId?: string; label: string; runId: string | null; runAttempt?: number; error?: string | null; canRetry?: true;
  failureStage?: RunFailureStage;
};

const historyPageSize = 10;

function recentResult(at: string, label: string): string {
  return `最近结果 · ${label} · ${new Date(at).toLocaleString()}`;
}

function runOutcome(state: RunState, replyDeliveryStatus?: ResultDelivery["status"]): string {
  return replyDeliveryStatus === "pending" ? "回复待投递" : labels[state];
}

function latestSummary(result: AutomationLatestResult | null | undefined): string {
  const summary = result ? recentResult(result.at, "runState" in result
    ? runOutcome(result.runState, result.replyDeliveryStatus) : occurrence(result.occurrenceStatus)) : result === null ? "暂无运行记录" : "";
  return `<small data-latest-result ${summary ? "" : "hidden"}>${h(summary)}</small>`;
}

async function showAutomationHistory(button: HTMLButtonElement, load: () => Promise<HistoryRow[]>, count = historyPageSize,
                                     focusRunId?: string) {
  const rows = await load();
  const rule = button.closest("li");
  const slot = rule?.querySelector<HTMLElement>(".history");
  if (!slot?.isConnected) return;
  const latest = rule?.querySelector<HTMLElement>("[data-latest-result]");
  if (latest) {
    latest.textContent = rows.length ? recentResult(rows[0].at, rows[0].label) : "暂无运行记录";
    latest.hidden = false;
  }
  slot.hidden = false;
  if (!rows.length) {
    slot.innerHTML = "<p>还没有运行记录。</p>";
    return;
  }
  slot.innerHTML = '<div data-history-rows></div><button type="button" data-history-more hidden>显示更多</button>';
  const list = $("[data-history-rows]", slot);
  const more = $<HTMLButtonElement>("[data-history-more]", slot);

  const append = (pageSize: number) => {
    for (const row of rows.slice(list.childElementCount, list.childElementCount + pageSize)) {
      const { runId, runAttempt: expectedAttempt } = row;
      list.insertAdjacentHTML("beforeend", `<p tabindex="-1">${h(new Date(row.at).toLocaleString())} · ${h(row.label)}
        ${row.eventId ? `<code>${h(row.eventId)}</code>` : ""}
        ${runId ? `<button type="button" data-cmd="open-action" data-id="${h(runId)}">打开任务</button>` : ""}
        ${row.canRetry && runId ? '<button type="button" data-retry-run>重试任务</button>' : ""}
        ${row.failureStage ? `<small>${h(failureStageName[row.failureStage])}</small>` : ""}
        ${row.error && row.error !== "cancelled" ? `<small>${h(failure(row.error))}</small>` : ""}</p>`);
      const retry = list.lastElementChild?.querySelector<HTMLButtonElement>("[data-retry-run]");
      if (!retry || !runId) continue;
      const key = crypto.randomUUID();
      retry.onclick = async () => {
        retry.disabled = true;
        try {
          await api(`/api/runs/${segment(runId)}/retry-automation`, { key, expectedAttempt });
          await showAutomationHistory(button, load, list.childElementCount, runId);
        } catch (error) { notice(error); }
        finally { retry.disabled = false; }
      };
    }
    more.hidden = list.childElementCount >= rows.length;
  };

  more.onclick = () => {
    const firstAdded = list.childElementCount;
    append(historyPageSize);
    list.querySelectorAll<HTMLParagraphElement>("p")[firstAdded]?.focus();
  };
  const focusedRow = focusRunId ? rows.findIndex(({ runId }) => runId === focusRunId) : -1;
  append(Math.max(count, focusedRow + 1));
  if (focusRunId) {
    (list.children[focusedRow]?.querySelector<HTMLButtonElement>('button[data-cmd="open-action"]') ?? button).focus();
  }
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
