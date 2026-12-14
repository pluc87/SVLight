export function createSessionStrip({ tabs, prompt, select, durableDraft }) {
  const entries = new Map();
  let current;
  let draft = "";
  let busy = false;

  function render() {
    const nodes = [];
    for (const [id, entry] of entries) {
      const item = document.createElement("div");
      item.className = "session-tab";
      const active = current === id;
      const tab = document.createElement("button");
      tab.type = "button";
      tab.textContent = entry.title || "Fil sans titre";
      tab.title = tab.textContent;
      tab.disabled = busy && !active && id == null;
      if (active) tab.setAttribute("aria-current", "true");
      tab.onclick = () => select(id, entry.title);
      item.append(tab);
      if (!active && id !== null) {
        const close = document.createElement("button");
        close.type = "button";
        close.className = "session-close";
        close.textContent = "×";
        close.title = "Fermer l’onglet";
        close.setAttribute("aria-label", "Fermer l’onglet " + tab.textContent);
        close.disabled = busy;
        close.onclick = () => {
          entries.delete(id);
          render();
        };
        item.append(close);
      }
      nodes.push(item);
    }
    tabs.replaceChildren(...nodes);
    const active = tabs.querySelector('[aria-current="true"]');
    if (active && tabs.clientWidth) {
      const item = active.parentElement.getBoundingClientRect();
      const viewport = tabs.getBoundingClientRect();
      if (item.left < viewport.left) tabs.scrollLeft += item.left - viewport.left;
      if (item.right > viewport.right) tabs.scrollLeft += item.right - viewport.right;
    }
  }

  return {
    get current() { return current; },
    get title() { return entries.get(current)?.title; },
    setBusy(value) {
      if (busy === value) return;
      busy = value;
      render();
    },
    activate(id, title) {
      if (id !== current) {
        if (current === null) draft = prompt.value;
        else if (entries.has(current)) entries.get(current).draft = prompt.value;
        const text = id === null ? draft : entries.get(id)?.draft || "";
        prompt.value = durableDraft?.activate(id, text) ?? text;
      }
      if (id === null) entries.set(null, { title: "Nouveau fil" });
      else entries.delete(null);
      if (id != null) {
        const entry = entries.get(id) || { draft: "" };
        entry.title = formatTitle(title) || entry.title;
        entries.set(id, entry);
      }
      current = id;
      render();
    },
    name(id, title) {
      if (id != null && entries.get(id) && !entries.get(id).title) {
        entries.get(id).title = formatTitle(title);
        render();
      }
    },
    remove(id) {
      if (entries.delete(id)) render();
    },
    suspend() {
      if (current === null) draft = prompt.value;
      else if (entries.has(current)) entries.get(current).draft = prompt.value;
      durableDraft?.activate(undefined);
      current = undefined;
      prompt.value = "";
      render();
    },
  };
}

function formatTitle(title) {
  return title?.trim().replace(/\s+/g, " ").slice(0, 140);
}

export function setHistoryVisible(history, toggle, conversation, composer, visible, canCompose) {
  history.hidden = !visible;
  toggle.setAttribute("aria-expanded", String(visible));
  conversation.hidden = visible;
  composer.hidden = visible || !canCompose;
}

export function setAgentToggle(button, name, running) {
  const label = (running ? "Arrêter " : "Démarrer ") + name;
  button.textContent = running ? "■" : "▶";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.classList.toggle("running", running);
}
