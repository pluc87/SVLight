import { button, element } from "./dom.js";
import { t } from "./i18n.js";

export function subagents({ current }) {
  const threads = new Map();
  const views = new Map();
  let frame;
  const statuses = {
    pending: ["waiting", "En attente"], initializing: ["waiting", "En attente"],
    in_progress: ["active", "En cours"], inProgress: ["active", "En cours"], running: ["active", "En cours"],
    requires_action: ["waiting", "Action requise"], interrupted: ["stopped", "Interrompu"],
    shutdown: ["stopped", "Arrêté"], cancelled: ["stopped", "Annulé"], closed: ["stopped", "Arrêté"],
    completed: ["done", "Terminé"], failed: ["error", "Échec"], errored: ["error", "Échec"],
  };
  const order = ["waiting", "active", "error", "done", "stopped", "unknown"];
  const stateOf = (record) => Object.hasOwn(statuses, record.status) ? statuses[record.status] : ["unknown", "État inconnu"];
  const key = (agent, id) => JSON.stringify([agent, id]);

  function render() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      for (const [agent, view] of views) renderView(agent, view);
    });
  }

  function renderView(agent, view) {
    const { panel, list, toggle, cards, empty, heading } = view;
    const id = current(agent);
    const records = id && threads.get(key(agent, id));
    toggle.hidden = !id;
    const entries = [...(records?.values() || [])];
    const pending = entries.filter((record) => ["waiting", "active"].includes(stateOf(record)[0])).length;
    toggle.textContent = records?.size ? "♧ " + (pending ? pending + "/" : "") + records.size : "♧";
    toggle.title = toggle.ariaLabel = t("Sous-agents du fil") + (records?.size ? " (" + records.size + ")" : "");
    toggle.classList.toggle("subagents-active", pending > 0);
    heading.textContent = toggle.title;
    if (!id) panel.hidden = true;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) return;
    if (view.rendered !== id) {
      list.replaceChildren();
      cards.clear();
      view.rendered = id;
    }
    empty.hidden = entries.length > 0;
    empty.textContent = t("Aucun sous-agent signalé dans ce fil.", "No subagents reported for this conversation.");
    for (const [child, card] of cards) if (!records?.has(child)) {
      card.details.remove();
      cards.delete(child);
    }
    entries.sort((a, b) => order.indexOf(stateOf(a)[0]) - order.indexOf(stateOf(b)[0]));
    for (const [index, record] of entries.entries()) {
      if (!cards.has(record.id)) cards.set(record.id, createCard());
      const { details, title, badge, model, task, output, result, none } = cards.get(record.id);
      if (list.children[index] !== details) list.insertBefore(details, list.children[index] || null);
      const [state, label] = stateOf(record);
      badge.dataset.state = state;
      write(badge, t(label));
      write(title, record.title || t("Sous-agent") + " " + record.id.slice(0, 8));
      title.title = record.title ? record.title + " · " + record.id : record.id;
      model.hidden = !record.model;
      write(model, record.model || "");
      none.hidden = Boolean(record.description || record.text || record.result);
      write(none, t("Cet agent n’a transmis aucun extrait pour le moment.", "No excerpt reported by this agent yet."));
      task.set("Tâche", record.description);
      output.set("Activité", record.result === record.text ? "" : record.text);
      result.set("Résultat", record.result);
    }
  }

  function write(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function createCard() {
    const details = element("details", "", "subagent-card");
    const summary = element("summary");
    const title = element("strong", "", "subagent-card-title");
    const badge = element("span", "", "subagent-status");
    const model = element("small", "", "subagent-model");
    const none = element("p", "", "linked-meta");
    summary.append(title, badge);
    details.append(summary, model, none);
    function section() {
      const block = element("div", "", "subagent-output");
      const heading = element("strong");
      const text = element("pre");
      block.append(heading, text);
      details.append(block);
      return { set(label, value) {
        block.hidden = !value;
        if (value) { write(heading, t(label)); write(text, value); }
      } };
    }
    return { details, title, badge, model, none, task: section(), output: section(), result: section() };
  }

  function connect(agent, host) {
    const panel = element("section", "", "agent-overlay subagent-panel");
    const title = t("Sous-agents du fil", "Conversation subagents");
    panel.ariaLabel = title;
    panel.hidden = true;
    const list = element("div");
    const empty = element("p", "", "linked-meta");
    const heading = element("div", "", "overlay-heading");
    const toggle = button("♧", () => show(panel.hidden), "session-icon subagent-toggle", title);
    toggle.hidden = true;
    const close = button("×", () => { show(false); toggle.focus(); }, "icon", t("Fermer", "Close"));
    function show(visible) {
      panel.hidden = !visible;
      renderView(agent, views.get(agent));
      if (visible) close.focus();
    }
    const headingLabel = element("strong", title);
    heading.append(headingLabel, close);
    panel.append(heading, empty, list);
    panel.onkeydown = (event) => { if (event.key === "Escape") close.click(); };
    views.set(agent, { panel, list, toggle, empty, heading: headingLabel, cards: new Map() });
    mount(agent, host);
  }

  function mount(agent, host) {
    const { panel, toggle } = views.get(agent);
    host.querySelector(".session-bar").append(toggle);
    host.append(panel);
  }

  function update(agent, entry) {
    if (typeof entry?.root !== "string" || typeof entry.id !== "string" || !entry.root || !entry.id) return;
    const root = key(agent, entry.root);
    if (!threads.has(root) && threads.size >= 24) threads.delete(threads.keys().next().value);
    const records = threads.get(root) || new Map();
    threads.set(root, records);
    if (!records.has(entry.id) && records.size >= 64) records.delete(records.keys().next().value);
    const record = records.get(entry.id) || { id: entry.id, text: "" };
    for (const field of ["title", "description", "model", "status", "result"]) {
      if (typeof entry[field] === "string" && entry[field]) record[field] = entry[field].slice(0, 2500);
    }
    if (typeof entry.text === "string") record.text = (record.text + entry.text).slice(-8000);
    records.set(entry.id, record);
    render();
  }

  function codex(root, item) {
    if (item.type === "subAgentActivity") {
      update("codex", { root, id: item.agentThreadId, title: item.agentPath, model: item.model, status: item.kind });
    } else if (item.type === "collabAgentToolCall") {
      for (const id of item.receiverThreadIds || []) {
        const state = item.agentsStates?.[id];
        update("codex", { root, id, status: state?.status || item.status, model: item.model,
          description: item.prompt, result: state?.message });
      }
    }
  }
  function disconnect(agent, id) {
    const records = threads.get(key(agent, id));
    for (const record of records?.values() || []) {
      if (["pending", "in_progress", "running", "requires_action"].includes(record.status)) record.status = "unknown";
    }
    render();
  }

  document.addEventListener("vslight:languagechange", render);
  return { render, update, codex, connect, mount, disconnect };
}
