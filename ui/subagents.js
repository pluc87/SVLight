import { button, element } from "./dom.js";
import { t } from "./i18n.js";

export function subagents({ current }) {
  const threads = new Map();
  const views = new Map();
  let frame;
  const statusLabels = {
    pending: "En attente", in_progress: "En cours", running: "En cours",
    completed: "Terminé", failed: "Échec", unknown: "État inconnu",
  };
  const key = (agent, id) => JSON.stringify([agent, id]);

  function render() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      for (const [agent, view] of views) renderView(agent, view);
    });
  }

  function renderView(agent, { panel, list, toggle }) {
    const id = current(agent);
    const records = id && threads.get(key(agent, id));
    toggle.hidden = !id;
    toggle.textContent = records?.size ? "♧ " + records.size : "♧";
    toggle.title = toggle.ariaLabel = t("Sous-agents du fil", "Conversation subagents");
    if (!id) panel.hidden = true;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) return;
    const expanded = new Set([...list.querySelectorAll("details[open]")].map((node) => node.dataset.child));
    if (!records?.size) {
      list.textContent = t("Aucun sous-agent signalé dans ce fil.", "No subagents reported for this conversation.");
      return;
    }
    list.replaceChildren(...[...records.values()].map((record) => {
      const details = document.createElement("details");
      details.dataset.child = record.id;
      details.open = expanded.has(record.id);
      const summary = document.createElement("summary");
      const status = statusLabels[record.status];
      summary.textContent = [record.title || record.id, record.model, status ? t(status) : record.status].filter(Boolean).join(" · ");
      const context = document.createElement("pre");
      context.textContent = [record.description, record.text, record.result].filter(Boolean).join("\n\n")
        || t("Cet agent n’a transmis aucun extrait pour le moment.", "No excerpt reported by this agent yet.");
      details.append(summary, context);
      return details;
    }));
  }

  function connect(agent, host) {
    const panel = element("section", "", "agent-overlay subagent-panel");
    const title = t("Sous-agents du fil", "Conversation subagents");
    panel.ariaLabel = title;
    panel.hidden = true;
    const list = element("div");
    const heading = element("div", "", "overlay-heading");
    const toggle = button("♧", () => show(panel.hidden), "session-icon subagent-toggle", title);
    toggle.hidden = true;
    const close = button("×", () => { show(false); toggle.focus(); }, "icon", t("Fermer", "Close"));
    function show(visible) {
      panel.hidden = !visible;
      renderView(agent, views.get(agent));
      if (visible) close.focus();
    }
    heading.append(element("strong", title), close);
    panel.append(heading, list);
    panel.onkeydown = (event) => { if (event.key === "Escape") close.click(); };
    host.querySelector(".session-bar").append(toggle);
    host.append(panel);
    views.set(agent, { panel, list, toggle });
  }

  function update(agent, entry) {
    if (!entry.root || !entry.id) return;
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
  function disconnect(agent) {
    const records = threads.get(key(agent, current(agent)));
    for (const record of records?.values() || []) {
      if (["pending", "in_progress", "running", "requires_action"].includes(record.status)) record.status = "unknown";
    }
    render();
  }

  document.addEventListener("vslight:languagechange", render);
  return { render, update, codex, connect, disconnect };
}
