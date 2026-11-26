export function subagents({ current, panel, list }) {
  const threads = new Map();
  let frame;
  const key = (agent, id) => JSON.stringify([agent, id]);

  function render() {
    if (panel.hidden || frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (panel.hidden) return;
      const selected = current();
      const records = selected && threads.get(key(selected.agent, selected.id));
      const expanded = new Set([...list.querySelectorAll("details[open]")].map((node) => node.dataset.child));
      if (!records?.size) {
        list.textContent = selected ? "Aucun sous-agent signalé dans ce fil." : "Sélectionne un fil de conversation.";
        return;
      }
      list.replaceChildren(...[...records.values()].map((record) => {
        const details = document.createElement("details");
        details.dataset.child = record.id;
        details.open = expanded.has(record.id);
        const summary = document.createElement("summary");
        summary.textContent = [record.title || record.id, record.model, record.status].filter(Boolean).join(" · ");
        const context = document.createElement("pre");
        context.textContent = [record.description, record.text, record.result].filter(Boolean).join("\n\n")
          || "Cet agent n’a transmis aucun extrait pour le moment.";
        details.append(summary, context);
        return details;
      }));
    });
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
  return { render, update, codex };
}
