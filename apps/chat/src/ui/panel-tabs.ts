import { h } from "@hyperbot/local-app/view";

export function panelTabBar(label: string, tabs: { id: string; label: string }[]) {
  return `<div class="panel-tabs" role="tablist" aria-label="${h(label)}" ${tabs.length < 2 ? "hidden" : ""}>
    ${tabs.map(({ id, label }) => `<button type="button" id="${h(id)}-tab" role="tab"
      aria-controls="${h(id)}" aria-selected="false" tabindex="-1">${h(label)}</button>`).join("")}
  </div>`;
}

export function bindPanelTabs(view: HTMLElement, initial?: string) {
  const buttons = [...view.querySelectorAll<HTMLButtonElement>('.panel-tabs [role="tab"]')];
  function select(active: HTMLButtonElement) {
    for (const button of buttons) {
      const selected = button === active;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      const id = button.getAttribute("aria-controls")!;
      const panel = view.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
      if (panel) {
        panel.hidden = !selected;
        panel.setAttribute("role", "tabpanel");
        if (!button.closest("[hidden]")) panel.setAttribute("aria-labelledby", button.id);
      }
      if (selected) view.dataset.activePanel = id;
    }
  }
  for (const [index, button] of buttons.entries()) {
    button.onclick = () => select(button);
    button.onkeydown = (event) => {
      const target = { ArrowLeft: (index + buttons.length - 1) % buttons.length, ArrowRight: (index + 1) % buttons.length,
        Home: 0, End: buttons.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      select(buttons[target]);
      buttons[target].focus();
    };
  }
  const first = buttons.find((button) => button.getAttribute("aria-controls") === initial) ?? buttons[0];
  if (first) select(first);
}
