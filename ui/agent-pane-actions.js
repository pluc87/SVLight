import { actionPopover, bindContextMenu } from "./action-popover.js";
import { button, element } from "./dom.js";
import { t } from "./i18n.js";

const icons = {
  threads: "M5 5h14v11H9l-4 3V5Zm3 4h8m-8 3h6",
  close: "m6 6 12 12M18 6 6 18",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  compact: "M4 5h16M4 19h16m-8-12v4m-3-2 3 3 3-3m-3 8v-4m-3 2 3-3 3 3",
};

function icon(name) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", icons[name]);
  svg.append(path);
  return svg;
}

function stateLabel(thread) {
  if (thread?.waiting) return t("Autorisation requise", "Permission required");
  if (thread?.busy) return t("En cours", "In progress");
  return "";
}

// Each action belongs to the mounted conversation. The caller supplies its
// close callback separately from the service controls.
export function agentPaneActions(pane, { signal } = {}) {
  const bar = pane.querySelector(":scope > .session-bar");
  const menu = actionPopover();
  const header = element("div", "", "agent-pane-actions");
  const project = element("span", "", "agent-pane-project");
  const threadName = element("span", "", "agent-pane-thread");
  const state = element("span", "", "agent-pane-state");
  state.setAttribute("role", "status");
  const identity = element("div", "", "agent-pane-identity");
  identity.append(project, threadName, state);

  let model = { threads: [], actions: [] };
  let originalControls = [];
  const active = () => model.threads.find((thread) => thread.id === model.active);
  const choose = button("", (event) => showThreads(event), "agent-pane-control");
  choose.setAttribute("aria-haspopup", "menu");
  choose.setAttribute("aria-expanded", "false");
  const count = element("span");
  choose.append(icon("threads"), count);
  const close = button("", () => active()?.close?.(), "agent-pane-control");
  close.append(icon("close"));
  const compact = button("", () => {
    if (available(model.compact)) model.compact.click();
  }, "agent-pane-control");
  compact.append(icon("compact"));
  const more = button("", (event) => showActions(event), "agent-pane-control");
  more.append(icon("more"));
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  header.append(identity, choose, close, compact, more);
  bar.after(header);
  pane.classList.add("agent-pane-with-actions");

  function showThreads(event) {
    const ordered = [...model.threads].sort((a, b) => Number(Boolean(b.waiting)) - Number(Boolean(a.waiting)));
    menu.open(choose, choose.ariaLabel, ordered.map((thread) => [
      [thread.title, stateLabel(thread)].filter(Boolean).join(" · "), () => thread.select(),
      true, thread.id === model.active,
    ]), event);
  }

  function showActions(event) {
    const items = model.actions.filter(({ control }) => control && !control.hidden);
    if (model.interrupt && !model.interrupt.hidden) {
      items.push({ control: model.interrupt, label: model.interruptLabel });
    }
    if (model.service && !model.service.hidden) {
      items.push({
        control: model.service,
        label: model.serviceLabel || model.service.ariaLabel || model.service.title,
      });
    }
    const actions = items.map(({ control, label }) => [
      label || control.ariaLabel || control.title || control.textContent.trim(),
      () => { if (available(control)) control.click(); }, !control.disabled,
    ]);
    if (model.rename) actions.unshift([t("Renommer le fil"), model.rename]);
    menu.open(more, more.ariaLabel, actions, event);
  }

  for (const [control, open] of [[choose, showThreads], [more, showActions]]) {
    bindContextMenu(control, (event) => {
      event.preventDefault();
      open(event);
    }, { signal });
    control.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowDown" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      open(event);
    }, { signal });
  }

  function render(next = model) {
    model = next;
    const thread = active();
    const waiting = model.threads.filter((entry) => entry.waiting).length;
    project.hidden = !model.project;
    project.textContent = model.project || "";
    project.title = project.textContent;
    threadName.textContent = thread?.title || t("Aucun fil ouvert", "No open conversation");
    threadName.title = threadName.textContent;
    const status = stateLabel(thread);
    if (state.textContent !== status) state.textContent = status;
    state.hidden = !state.textContent;
    state.dataset.waiting = String(Boolean(thread?.waiting));
    state.dataset.busy = String(Boolean(thread?.busy && !thread?.waiting));
    choose.hidden = !model.threads.length;
    choose.dataset.waiting = String(Boolean(waiting));
    count.textContent = waiting ? "!" + waiting : String(model.threads.length);
    choose.title = choose.ariaLabel = t("Conversations ouvertes") + " · " + model.threads.length +
      (waiting ? " · " + t("Autorisations en attente", "Pending permissions") + " " + waiting : "");
    close.hidden = !thread;
    close.disabled = !thread?.close;
    close.title = close.ariaLabel = thread?.close
      ? t("Fermer le fil") + " · " + thread.title
      : thread?.closeUnavailable || t("La fermeture de ce fil est indisponible", "Closing this conversation is unavailable");
    compact.hidden = !model.compact || model.compact.hidden;
    compact.disabled = !available(model.compact);
    compact.title = compact.ariaLabel = t("Compacter le contexte", "Compact context");
    more.hidden = !model.rename && !model.actions.some(({ control }) => control && !control.hidden) &&
      [model.service, model.interrupt].every((control) => !control || control.hidden);
    more.title = more.ariaLabel = t("Autres actions", "More actions");
    header.hidden = !thread && compact.hidden && more.hidden;

    const moved = [...model.actions.map(({ control }) => control), model.compact].filter(Boolean);
    for (const control of originalControls) {
      if (!moved.includes(control)) control.removeAttribute("data-agent-pane-overflow");
    }
    for (const control of moved) control.setAttribute("data-agent-pane-overflow", "");
    originalControls = moved;
  }

  function dispose() {
    menu.dispose();
    for (const control of originalControls) control.removeAttribute("data-agent-pane-overflow");
    pane.classList.remove("agent-pane-with-actions");
    header.remove();
    document.removeEventListener("vslight:languagechange", renderLanguage);
  }

  const renderLanguage = () => render();
  document.addEventListener("vslight:languagechange", renderLanguage);
  signal?.addEventListener("abort", dispose, { once: true });
  render();
  return {
    render, dispose, dismiss: () => menu.dispose(),
    focusThreads() {
      if (!choose.getClientRects().length) return false;
      choose.focus({ preventScroll: true });
      return true;
    },
  };
}

function available(control) {
  return control?.isConnected && !control.hidden && !control.disabled;
}

export function showAgentActivity(control, { active, waiting }) {
  for (const [isWaiting, count, label] of [
    [false, active, t("Conversations actives", "Active conversations")],
    [true, waiting, t("Autorisations en attente", "Pending permissions")],
  ]) {
    let badge = control.querySelector('.agent-pane-activity[data-waiting="' + isWaiting + '"]');
    if (!count) {
      badge?.remove();
      continue;
    }
    if (!badge) {
      badge = element("span", "", "agent-pane-activity");
      badge.dataset.waiting = String(isWaiting);
      badge.setAttribute("role", "img");
      control.append(badge);
    }
    const text = isWaiting ? "!" + count : String(count);
    if (badge.textContent !== text) badge.textContent = text;
    badge.title = badge.ariaLabel = label + " · " + count;
  }
}
