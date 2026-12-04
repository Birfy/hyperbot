import type { BotComputer, ComputerInput, ComputerLease, ComputerTakeoverTarget } from "@hyperbot/contracts";
import { $, api, ChatError, controls, errorMessage, h, noticeError, readJson, request, segment, submitted } from "./view.js";

type Target = { botId: string; name: string } & ComputerTakeoverTarget;
type ActiveLease = ComputerLease & Pick<Target, "runId" | "actionId">;
const statusLabels: Record<BotComputer["state"], string> = {
  disabled: "Desktop disabled", sleeping: "Sleeping", starting: "Starting", ready: "Ready",
  agent: "Bot in control", takeover: "Human takeover", fault: "Desktop temporarily unavailable",
};
const leases = new Map<string, ActiveLease>();
const keyNames = new Set(["Enter", "Escape", "BackSpace", "Tab", "Space", "Delete", "Home", "End", "PageUp",
  "PageDown", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
let closePrevious: (() => void) | undefined;

function leaseUnavailable(error: unknown): boolean {
  return error instanceof ChatError && (error.status === 401 || error.status === 403 || error.code === "computer_not_found"
    || error.code === "computer_lease_required" || error.code === "computer_lease_invalid");
}

export function openDesktop(target: Target, returned: () => void) {
  closePrevious?.();
  const dialog = controls(`${target.name}'s computer`, `<div class="desktop-body">
    <div class="desktop-bar"><span id="desktop-status" class="status" role="status">Checking status</span>
      <div class="actions"><button id="wake-desktop" type="button">Wake</button><button id="sleep-desktop" type="button">Sleep</button></div></div>
    <div class="desktop-screen"><img id="desktop-frame" alt="Bot computer screen" tabindex="0" hidden>
      <span id="desktop-empty">Waiting for the desktop</span></div>
    <div class="desktop-bar"><div id="desktop-owner" class="muted" aria-live="polite"></div>
      <div class="actions"><button id="take-desktop" type="button" class="primary">Take over</button>
      <button id="return-desktop" type="button" class="primary" hidden>Return computer</button></div></div>
    <form id="desktop-paste" class="inline-form" hidden><input name="text" aria-label="Send text to computer" autocomplete="off" maxlength="4000"
      placeholder="Paste into the active window"><button type="submit">Input</button></form>
    <form id="desktop-url" class="inline-form" hidden><input name="url" type="url" aria-label="URL to open" autocomplete="off"
      placeholder="https://"><button type="submit">Open URL</button></form></div>`, $("#desktop") as HTMLDialogElement);
  const path = `/api/bots/${segment(target.botId)}/computer`;
  const query = target.runId ? `?runId=${segment(target.runId)}` : "";
  const screen = $<HTMLImageElement>("#desktop-frame", dialog);
  const state = $("#desktop-status", dialog);
  const empty = $("#desktop-empty", dialog);
  const owner = $("#desktop-owner", dialog);
  const wake = $<HTMLButtonElement>("#wake-desktop", dialog);
  const sleep = $<HTMLButtonElement>("#sleep-desktop", dialog);
  const take = $<HTMLButtonElement>("#take-desktop", dialog);
  const release = $<HTMLButtonElement>("#return-desktop", dialog);
  const paste = $<HTMLFormElement>("#desktop-paste", dialog);
  const openUrl = $<HTMLFormElement>("#desktop-url", dialog);
  const controller = new AbortController();
  let computer: BotComputer | undefined;
  let objectUrl: string | undefined;
  let frameLease: ActiveLease | undefined;
  let pendingHandback: ActiveLease | undefined;
  let reading = false;
  let lastWheel = 0;
  let busy = false;

  function heldLease() {
    const lease = leases.get(target.botId);
    if (lease && Date.parse(lease.expiresAt) > Date.now()) return lease;
    leases.delete(target.botId);
  }

  function localLease(lease = heldLease()) {
    if (lease && lease.runId === target.runId && (!target.actionId || lease.actionId === target.actionId)
      && (target.expectedAttempt === undefined || target.expectedAttempt === lease.runAttempt)) return lease;
  }

  function forget(lease: ActiveLease) {
    if (leases.get(target.botId) === lease) leases.delete(target.botId);
  }

  function frameInputLease(lease = localLease()) {
    if (!pendingHandback && navigator.onLine && lease && lease === frameLease && !screen.hidden) return lease;
  }

  function hideFrame(message: string) {
    frameLease = undefined;
    screen.hidden = true;
    screen.removeAttribute("src");
    empty.textContent = message;
    empty.hidden = false;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
  }

  function render() {
    const held = heldLease();
    const active = localLease(held);
    const heldForAnotherTask = !!held && !active;
    const online = navigator.onLine;
    const label = !online ? "Disconnected" : computer ? statusLabels[computer.state] : "Checking status";
    if (state.textContent !== label) state.textContent = label;
    if (!online) {
      hideFrame("The desktop view will reload when the connection returns.");
    } else if (computer?.requiresLeaseForFrame && !active) {
      hideFrame("Take over to see the desktop.");
    } else if (computer && ["disabled", "sleeping", "starting", "fault"].includes(computer.state)) {
      hideFrame(statusLabels[computer.state]);
    }
    const interactive = !!frameInputLease(active);
    const canWake = computer && ["sleeping", "fault"].includes(computer.state);
    wake.hidden = sleep.hidden = !!computer?.requiresLeaseForFrame;
    wake.disabled = busy || !online || !canWake;
    sleep.disabled = busy || !online || computer?.state !== "ready";
    take.hidden = !!(active || pendingHandback);
    take.disabled = busy || !online || heldForAnotherTask || !computer || computer.state === "disabled" || computer.state === "starting";
    release.hidden = !(active || pendingHandback);
    release.disabled = busy || !online;
    paste.hidden = openUrl.hidden = !interactive;
    screen.classList.toggle("interactive", interactive);
    const inputStatus = pendingHandback ? "Return status could not be confirmed. You can retry."
      : interactive ? "You have control. Click the screen to use the mouse and keyboard."
      : active ? "Controls will be available when the screen returns."
      : heldForAnotherTask ? "This computer is under takeover elsewhere. Return to the task or Bot page where you took over." : "";
    if (owner.textContent !== inputStatus) owner.textContent = inputStatus;
  }

  async function poll() {
    if (reading || controller.signal.aborted || !navigator.onLine) return;
    reading = true;
    const observedLease = heldLease();
    try {
      const status = await request(path + query, { signal: controller.signal });
      computer = await readJson<BotComputer>(status, controller.signal);
      if (controller.signal.aborted) return;
      if (observedLease && !busy) {
        const canSeeLease = !computer.requiresLeaseForFrame || computer.runId === observedLease.runId;
        if (computer.state !== "takeover" || observedLease.computerId !== computer.id
          || (canSeeLease && computer.leaseExpiresAt !== observedLease.expiresAt)) forget(observedLease);
      }
      render();
      const viewingLease = localLease();
      if (["ready", "agent", "takeover"].includes(computer.state) && (!computer.requiresLeaseForFrame || viewingLease)) {
        const frame = await request(`${path}/frame${query}`, { signal: controller.signal,
          headers: viewingLease ? { "x-hyperbot-computer-lease": viewingLease.token } : undefined });
        const blob = await frame.blob();
        if (controller.signal.aborted || !navigator.onLine || localLease() !== viewingLease) return;
        const next = URL.createObjectURL(blob);
        screen.src = next;
        screen.hidden = false;
        empty.hidden = true;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = next;
        frameLease = viewingLease;
        render();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const denied = leaseUnavailable(error);
      if (observedLease && localLease(observedLease) && denied) forget(observedLease);
      hideFrame("The desktop view is currently unavailable.");
      render();
      if (navigator.onLine) state.textContent = errorMessage(error);
    } finally {
      reading = false;
    }
  }

  async function command(action: () => Promise<unknown>) {
    if (busy || !navigator.onLine) return;
    busy = true;
    render();
    try { await action(); } catch (error) { if (!controller.signal.aborted) noticeError(error); }
    finally { busy = false; if (!controller.signal.aborted) { render(); void poll(); } }
  }

  async function input(data: ComputerInput) {
    const lease = frameInputLease();
    if (!lease || busy || controller.signal.aborted) return false;
    try {
      await request(`${path}/input`, { method: "POST", body: { token: lease.token, input: data }, signal: controller.signal });
      return true;
    } catch (error) {
      if (leaseUnavailable(error)) forget(lease);
      if (!controller.signal.aborted) { render(); noticeError(error); }
      return false;
    } finally { void poll(); }
  }

  wake.onclick = () => void command(async () => { computer = await api(`${path}/wake`, {}); });
  sleep.onclick = () => void command(async () => { computer = await api(`${path}/sleep`, {}); });
  take.onclick = () => void command(async () => {
    const { runId, actionId, expectedAttempt } = target;
    const lease = await api<ComputerLease>(`${path}/lease`, { runId, actionId, expectedAttempt });
    leases.set(target.botId, { ...lease, runId, actionId, runAttempt: lease.runAttempt ?? expectedAttempt });
  });
  release.onclick = () => void command(async () => {
    const lease = pendingHandback ?? localLease();
    if (!lease) return;
    pendingHandback = lease;
    try { await api(`${path}/lease`, { token: lease.token }, "DELETE"); }
    catch (error) {
      if (leaseUnavailable(error)) {
        pendingHandback = undefined;
        forget(lease);
      }
      throw error;
    }
    pendingHandback = undefined;
    forget(lease);
    if (target.actionId && !controller.signal.aborted) {
      close();
      dialog.close();
    }
    returned();
  });
  screen.onclick = (event) => {
    if (!frameInputLease() || !computer) return;
    const { left, top, width, height } = screen.getBoundingClientRect();
    const x = Math.floor((event.clientX - left) * computer.width / width);
    const y = Math.floor((event.clientY - top) * computer.height / height);
    if (x >= 0 && x < computer.width && y >= 0 && y < computer.height) void input({ type: "click", x, y });
  };
  screen.addEventListener("wheel", (event) => {
    if (!frameInputLease()) return;
    event.preventDefault();
    if (Date.now() - lastWheel < 150) return;
    lastWheel = Date.now();
    void input({ type: "scroll", amount: Math.min(8, Math.max(1, Math.round(Math.abs(event.deltaY) / 45))),
      direction: event.deltaY < 0 ? "up" : "down" });
  }, { passive: false });
  screen.onkeydown = (event) => {
    if (!frameInputLease() || event.key === "Tab" || event.key === "Escape") return;
    const key = event.key === " " ? "Space" : event.key === "Backspace" ? "BackSpace" : event.key;
    if (!keyNames.has(key) && !/^[a-zA-Z0-9]$/.test(key)) return;
    event.preventDefault();
    const keys = [...(event.ctrlKey || event.metaKey ? ["Control"] : []),
      ...(event.altKey ? ["Alt"] : []), ...(event.shiftKey ? ["Shift"] : []), key];
    void input({ type: "key", keys });
  };
  for (const [name, form] of [["text", paste], ["url", openUrl]] as const) {
    form.onsubmit = (event) => {
      event.preventDefault();
      const value = String(new FormData(form).get(name) ?? "");
      if (value) void submitted(form, async () => {
        if (await input(name === "text" ? { type: "text", text: value } : { type: "open_url", url: value })) form.reset();
      });
    };
  }
  const timer = setInterval(() => void poll(), 1150);
  function close() {
    controller.abort();
    clearInterval(timer);
    window.removeEventListener("online", poll);
    window.removeEventListener("offline", render);
    dialog.removeEventListener("close", onDialogClose);
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (closePrevious === close) closePrevious = undefined;
  }
  function onDialogClose() { if (!dialog.open) close(); }
  closePrevious = close;
  dialog.addEventListener("close", onDialogClose);
  window.addEventListener("online", poll);
  window.addEventListener("offline", render);
  render();
  void poll();
}

export function desktopButton(botId: string, name: string, runId?: string, actionId?: string, attempt?: number) {
  return `<button type="button" data-cmd="desktop" data-id="${h(botId)}" data-name="${h(name)}"
    data-run="${h(runId)}" data-action="${h(actionId)}" data-attempt="${h(runId ? attempt : undefined)}">${actionId ? "Open computer and take over" : "Computer"}</button>`;
}
