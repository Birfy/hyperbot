import type { RunSteeringReceipt, RunSummary } from "@hyperbot/contracts";
import { $, api, controls, formValues, h, PendingSubmissions, segment, submitted } from "@hyperbot/local-app/view";

const pending = new PendingSubmissions("hyperbot.pending-steering");
const statusLabels = {
  pending: "Queued", received: "Received by Bot", not_received: "Task ended before delivery", unconfirmed: "Delivery unconfirmed",
};

export const clearSteeringSubmissions = () => pending.clear();

export async function addRunInstruction(id: string, userId: string): Promise<void> {
  const task = `/api/runs/${segment(id)}`;
  const { run, canSteer } = await api<RunSummary>(task + "/summary");
  if (!canSteer) {
    controls("Add instruction", '<div class="sheet-body"><p>This task does not accept additional instructions.</p></div>');
    return;
  }
  const attempt = run.attempt ?? 0;
  const path = task + "/steering";
  const dialog = controls("Add instruction", `<div class="sheet-body">
    <form id="steering-form"><label>Instruction<textarea name="text" maxlength="2000" rows="3" required autofocus></textarea></label>
      <div class="actions"><button class="primary" type="submit">Send instruction</button></div>
    </form>
    <ul id="steering-receipts" aria-label="Instruction delivery" aria-live="polite"></ul></div>`);
  const form = $<HTMLFormElement>("#steering-form", dialog);
  const list = $("#steering-receipts", dialog);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshId = 0;
  let awaitingReceipt = false;

  async function refresh() {
    clearTimeout(timer);
    const sequence = ++refreshId;
    const entries = await api<RunSteeringReceipt[]>(`${path}?attempt=${attempt}`).catch(() => undefined);
    if (!dialog.open || !list.isConnected || sequence !== refreshId) return;
    if (entries) {
      awaitingReceipt = entries.some(({ status }) => status === "pending");
      const markup = entries.map(({ text, status }) => `<li>${h(text)} <span class="muted">· ${statusLabels[status]}</span></li>`).join("");
      if (list.innerHTML !== markup) list.innerHTML = markup;
    }
    if (awaitingReceipt) timer = setTimeout(() => void refresh(), 800);
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    void submitted(form, async () => {
      const text = formValues(form)("text");
      if (!text) return;
      const submission = await pending.prepare([userId, id, attempt, text]);
      const receipt = await api<RunSteeringReceipt>(path, { text, key: submission.key, expectedAttempt: attempt });
      awaitingReceipt ||= receipt.status === "pending";
      pending.complete(submission);
      form.reset();
      await refresh();
    });
  };
  dialog.addEventListener("close", () => clearTimeout(timer), { once: true });
  await refresh();
}
