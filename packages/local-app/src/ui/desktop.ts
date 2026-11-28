import type { BotComputer, ComputerInput, ComputerLease } from "@hyperbot/contracts";
import { $, api, controls, h, notice, request, segment, submitted } from "./view.js";

type Target = { botId: string; name: string; runId?: string; actionId?: string };
const statusLabels: Record<BotComputer["state"], string> = {
  disabled: "桌面未启用", sleeping: "休眠中", starting: "正在启动", ready: "已就绪",
  agent: "Bot 正在使用", takeover: "人工接管中", fault: "桌面暂时不可用",
};
const leases = new Map<string, ComputerLease>();
const keyNames = new Set(["Enter", "Escape", "BackSpace", "Tab", "Space", "Delete", "Home", "End", "PageUp",
  "PageDown", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
let closePrevious: (() => void) | undefined;

export function openDesktop(target: Target, returned: () => void) {
  closePrevious?.();
  const dialog = controls(`${target.name}的电脑`, `<div class="desktop-body">
    <div class="desktop-bar"><span id="desktop-status" class="status" role="status">读取状态</span>
      <div class="actions"><button id="wake-desktop" type="button">唤醒</button><button id="sleep-desktop" type="button">休眠</button></div></div>
    <div class="desktop-screen"><img id="desktop-frame" alt="Bot 电脑实时画面" tabindex="0" hidden>
      <span id="desktop-empty">等待桌面画面</span></div>
    <div class="desktop-bar"><div id="desktop-owner" class="muted" aria-live="polite"></div>
      <div class="actions"><button id="take-desktop" type="button" class="primary">接管电脑</button>
      <button id="return-desktop" type="button" class="primary" hidden>归还电脑</button></div></div>
    <form id="desktop-paste" class="inline-form" hidden><input name="text" aria-label="输入到电脑" autocomplete="off" maxlength="4000"
      placeholder="粘贴到当前窗口"><button type="submit">输入</button></form>
    <form id="desktop-url" class="inline-form" hidden><input name="url" type="url" aria-label="打开网页地址" autocomplete="off"
      placeholder="https://"><button type="submit">打开网页</button></form></div>`, $("#desktop") as HTMLDialogElement);
  const path = `/api/bots/${segment(target.botId)}/computer`;
  const query = target.runId ? `?runId=${segment(target.runId)}` : "";
  const screen = $<HTMLImageElement>("#desktop-frame");
  const state = $("#desktop-status");
  const controller = new AbortController();
  let computer: BotComputer | undefined;
  let objectUrl: string | undefined;
  let reading = false;
  let lastWheel = 0;
  let busy = false;

  function localLease() {
    const lease = leases.get(target.botId);
    if (lease && Date.parse(lease.expiresAt) > Date.now()) return lease;
    leases.delete(target.botId);
  }

  function render() {
    const active = localLease();
    state.textContent = computer ? statusLabels[computer.state] : "读取状态";
    const canWake = computer && ["sleeping", "fault"].includes(computer.state);
    const wake = $<HTMLButtonElement>("#wake-desktop");
    const sleep = $<HTMLButtonElement>("#sleep-desktop");
    wake.hidden = sleep.hidden = !!computer?.requiresLeaseForFrame;
    wake.disabled = busy || !canWake;
    sleep.disabled = busy || computer?.state !== "ready";
    const take = $<HTMLButtonElement>("#take-desktop");
    take.hidden = !!active;
    take.disabled = busy || !computer || computer.state === "disabled" || computer.state === "starting";
    const release = $<HTMLButtonElement>("#return-desktop");
    release.hidden = !active;
    release.disabled = busy;
    $("#desktop-paste").hidden = !active;
    $("#desktop-url").hidden = !active;
    screen.classList.toggle("interactive", !!active);
    $("#desktop-owner").textContent = active ? "你正在操作。点击画面可输入鼠标和键盘操作。" : "";
    if (computer?.requiresLeaseForFrame && !active) {
      screen.hidden = true;
      $("#desktop-empty").hidden = false;
      $("#desktop-empty").textContent = "接管后可查看桌面画面。";
    } else if (computer && ["disabled", "sleeping", "starting", "fault"].includes(computer.state)) {
      screen.hidden = true;
      $("#desktop-empty").hidden = false;
      $("#desktop-empty").textContent = statusLabels[computer.state];
    }
  }

  async function poll() {
    if (reading || controller.signal.aborted) return;
    reading = true;
    try {
      computer = await api<BotComputer>(path + query);
      if (controller.signal.aborted) return;
      if (computer.state !== "takeover" && !busy) leases.delete(target.botId);
      render();
      if (["ready", "agent", "takeover"].includes(computer.state) && (!computer.requiresLeaseForFrame || localLease())) {
        const frame = await request(`${path}/frame${query}`, { signal: controller.signal });
        const blob = await frame.blob();
        if (controller.signal.aborted) return;
        const next = URL.createObjectURL(blob);
        screen.src = next;
        screen.hidden = false;
        $("#desktop-empty").hidden = true;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = next;
      }
    } catch (error) {
      if (computer?.requiresLeaseForFrame) {
        screen.hidden = true;
        screen.removeAttribute("src");
        $("#desktop-empty").hidden = false;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = undefined;
      }
      if (!controller.signal.aborted) state.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      reading = false;
    }
  }

  async function command(action: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    render();
    try { await action(); } catch (error) { notice(error); }
    finally { busy = false; if (!controller.signal.aborted) { render(); void poll(); } }
  }

  async function input(data: ComputerInput) {
    const lease = localLease();
    if (!lease) return;
    try { await api(`${path}/input`, { token: lease.token, input: data }); }
    catch (error) { notice(error); }
    finally { void poll(); }
  }

  $<HTMLButtonElement>("#wake-desktop").onclick = () => void command(async () => { computer = await api(`${path}/wake`, {}); });
  $<HTMLButtonElement>("#sleep-desktop").onclick = () => void command(async () => { computer = await api(`${path}/sleep`, {}); });
  $<HTMLButtonElement>("#take-desktop").onclick = () => void command(async () => {
    const lease = await api<ComputerLease>(`${path}/lease`, { runId: target.runId, actionId: target.actionId });
    leases.set(target.botId, lease);
  });
  $<HTMLButtonElement>("#return-desktop").onclick = () => void command(async () => {
    const lease = localLease();
    if (!lease) return;
    await api(`${path}/lease`, { token: lease.token }, "DELETE");
    leases.delete(target.botId);
    returned();
  });
  screen.onclick = (event) => {
    if (!localLease() || !computer) return;
    const { left, top, width, height } = screen.getBoundingClientRect();
    const x = Math.floor((event.clientX - left) * computer.width / width);
    const y = Math.floor((event.clientY - top) * computer.height / height);
    if (x >= 0 && x < computer.width && y >= 0 && y < computer.height) void input({ type: "click", x, y });
  };
  screen.addEventListener("wheel", (event) => {
    if (!localLease()) return;
    event.preventDefault();
    if (Date.now() - lastWheel < 150) return;
    lastWheel = Date.now();
    void input({ type: "scroll", amount: Math.min(8, Math.max(1, Math.round(Math.abs(event.deltaY) / 45))),
      direction: event.deltaY < 0 ? "up" : "down" });
  }, { passive: false });
  screen.onkeydown = (event) => {
    if (!localLease() || event.key === "Tab" || event.key === "Escape") return;
    const key = event.key === " " ? "Space" : event.key === "Backspace" ? "BackSpace" : event.key;
    if (!keyNames.has(key) && !/^[a-zA-Z0-9]$/.test(key)) return;
    event.preventDefault();
    const keys = [...(event.ctrlKey || event.metaKey ? ["Control"] : []),
      ...(event.altKey ? ["Alt"] : []), ...(event.shiftKey ? ["Shift"] : []), key];
    void input({ type: "key", keys });
  };
  for (const name of ["text", "url"] as const) {
    const form = $<HTMLFormElement>(name === "text" ? "#desktop-paste" : "#desktop-url");
    form.onsubmit = (event) => {
      event.preventDefault();
      const value = String(new FormData(form).get(name) ?? "");
      if (value) void submitted(form, async () => {
        await input(name === "text" ? { type: "text", text: value } : { type: "open_url", url: value });
        form.reset();
      });
    };
  }
  const timer = setInterval(() => void poll(), 1150);
  closePrevious = () => {
    controller.abort();
    clearInterval(timer);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
  dialog.addEventListener("close", closePrevious, { once: true });
  void poll();
}

export function desktopButton(botId: string, name: string, runId?: string, actionId?: string) {
  return `<button type="button" data-cmd="desktop" data-id="${h(botId)}" data-name="${h(name)}"
    data-run="${h(runId)}" data-action="${h(actionId)}">${actionId ? "打开电脑并接管" : "电脑"}</button>`;
}
