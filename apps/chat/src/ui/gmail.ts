import type { AppConnection, ConnectionLink, ConnectionLinkStatus } from "@hyperbot/contracts";
import { $, api, choiceOptions, controls, formValues, h, segment, submitted } from "@hyperbot/local-app/view";

export async function reviewGmail(actionId: string, query: string, refresh: () => Promise<void>) {
  const dialog = controls("Gmail through Composio", '<div class="sheet-body" data-gmail><p role="status">Loading Gmail connections…</p></div>');
  const view = $("[data-gmail]", dialog);
  let link: ConnectionLink | undefined;
  const open = () => dialog.open && view.isConnected;
  async function update() {
    const [accounts, connection] = await Promise.all([
      api<AppConnection[]>("/api/connections"),
      link ? api<ConnectionLinkStatus>(`/api/connections/link/${segment(link.id)}`) : undefined,
    ]);
    if (!open()) return;
    const gmail = accounts.filter(({ toolkit, status }) => toolkit === "gmail" && status === "active");
    const url = link && connection?.status === "pending" ? new URL(link.url) : undefined;
    view.innerHTML = `<section class="settings-section panel-section"><h3>Search query</h3><pre class="panel-code">${h(query)}</pre></section>
      ${gmail.length ? `<form class="inline-form" data-gmail-search>
        <label>Gmail account<select name="connectionId" required>${choiceOptions(gmail.map(({ id, connectedAt }, i) => ({
          id, name: `Gmail account ${i + 1} · ${new Date(connectedAt).toLocaleString()}`,
        })))}</select></label><button type="submit" class="primary">Search once</button></form>` : ""}
      ${url?.protocol === "https:" ? `<p role="status">Waiting for Gmail authorization.</p><div class="actions">
        <a class="button primary" href="${h(url.href)}" target="_blank" rel="noopener noreferrer">Open Gmail authorization</a>
        <button type="button" data-gmail-refresh>Refresh after authorizing</button></div>` : `
        ${connection?.status === "expired" ? '<p role="status">This authorization link expired.</p>' : ""}
        <form data-gmail-link><button type="submit">${gmail.length ? "Connect another Gmail account" : "Connect Gmail"}</button></form>`}
      <p role="alert" data-gmail-error hidden></p>`;
    const search = view.querySelector<HTMLFormElement>("[data-gmail-search]");
    if (search) search.onsubmit = (event) => {
      event.preventDefault();
      void submitted(search, async () => {
        await api(`/api/actions/${segment(actionId)}`, { decision: "search_gmail", connectionId: formValues(search)("connectionId") });
        if (open()) dialog.close();
        await refresh();
      });
    };
    const connect = view.querySelector<HTMLFormElement>("[data-gmail-link]");
    if (connect) connect.onsubmit = (event) => {
      event.preventDefault();
      void submitted(connect, async () => {
        link = await api<ConnectionLink>("/api/connections", { toolkit: "gmail" });
        if (open()) await update();
      });
    };
    const reload = view.querySelector<HTMLButtonElement>("[data-gmail-refresh]");
    if (reload) reload.onclick = () => {
      reload.disabled = true;
      void update().catch(showError).finally(() => { reload.disabled = false; });
    };
  }
  function showError(error: unknown) {
    if (!open()) return;
    const status = view.querySelector<HTMLElement>("[data-gmail-error]") ?? view;
    status.hidden = false;
    status.textContent = error instanceof Error ? error.message : String(error);
  }
  await update().catch(showError);
}
