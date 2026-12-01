import { button, element, report } from "./dom.js";
import { t } from "./i18n.js";

// Each provider mounts just its selected pane. Detached panes still receive
// their own connection events and keep their drafts and bounded output.
export function conversationTabs({ api, reveal, changed, mounted }) {
  const groups = new Map();

  function make(group, body, id, worktree) {
    const lifetime = new AbortController();
    const nodes = new Map([...body.querySelectorAll("[id]")].map((node) => [node.id, node]));
    nodes.set(body.id, body);
    const scoped = id === null ? api : (route, data) => route.startsWith(group.agent + "/")
      ? api("agent/tab/request", { id, route, body: data || {} }) : api(route, data);
    const entry = { id, body, lifetime, api: scoped, worktree };
    entry.panel = group.create({
      lookup: (id) => nodes.get(id), signal: lifetime.signal, api: scoped,
      worktree,
      isSelected: () => group.selected === entry,
      parallel: (thread, options) => open(group.agent, thread, { worktree, ...options }),
    });
    return entry;
  }

  function register(agent, body, create) {
    const strip = element("div", "", "session-tabs conversation-tabs");
    strip.setAttribute("role", "group");
    strip.setAttribute("aria-label", t("Conversations ouvertes"));
    const group = { agent, template: body.cloneNode(true), create, strip, entries: [], opening: new Map() };
    const base = make(group, body, null);
    group.entries.push(base);
    group.selected = base;
    groups.set(agent, group);
    return base.panel;
  }

  function render(group) {
    const { selected, entries, strip } = group;
    selected.body.classList.toggle("has-conversation-tabs", entries.length > 1);
    if (entries.length === 1) { strip.remove(); return; }
    for (const entry of entries) {
      if (!entry.tab) {
        const tab = element("div", "", "session-tab");
        const select = button("", () => { show(group, entry); reveal(group.agent); });
        tab.append(select);
        if (entry.id !== null) {
          const close = button("×", () => closeTab(group, entry), "session-close", t("Fermer le fil"));
          tab.append(close);
        }
        entry.tab = { tab, select };
      }
      const { tab, select } = entry.tab;
      const title = entry.panel.title || t(entry.id === null ? "Fil principal" : "Nouveau fil");
      if (select.textContent !== title) select.textContent = select.title = title;
      if (entry === selected) select.setAttribute("aria-current", "true");
      else select.removeAttribute("aria-current");
      tab.classList.toggle("conversation-busy", busy(entry));
      tab.classList.toggle("conversation-approval", Boolean(entry.approval));
      if (tab.parentElement !== strip) strip.append(tab);
    }
    const sessions = selected.body.querySelector(".session-tabs:not(.conversation-tabs)");
    if (strip.parentElement !== sessions.parentElement) sessions.after(strip);
  }

  function show(group, entry) {
    if (group.selected !== entry) {
      const previous = group.selected.body;
      entry.body.hidden = previous.hidden;
      previous.replaceWith(entry.body);
      group.selected = entry;
      entry.approval = false;
      mounted(group.agent, entry.body);
      entry.panel.restoreScroll();
    }
    render(group);
  }

  function open(agent, thread, options) {
    const group = groups.get(agent);
    if (thread && group.opening.has(thread)) return group.opening.get(thread);
    const request = openTab(group, thread, options);
    if (!thread) return request;
    const tracked = request.finally(() => group.opening.delete(thread));
    group.opening.set(thread, tracked);
    return tracked;
  }

  async function openTab(group, thread, options) {
    const { agent } = group;
    const existing = thread && group.entries.find((entry) => entry.panel.current === thread);
    if (existing) {
      show(group, existing);
      reveal(agent);
      return existing;
    }
    const id = await api("agent/tab/open", { agent, worktree: options?.worktree });
    let entry;
    try {
      entry = make(group, group.template.cloneNode(true), id, options?.worktree);
      group.entries.push(entry);
      if (!options?.background) {
        show(group, entry);
        reveal(agent);
      }
      await entry.panel.startTab(thread, options);
      render(group);
      return entry;
    } catch (error) {
      if (entry) await closeTab(group, entry);
      else await api("agent/tab/close", { id }).catch(report);
      throw error;
    }
  }

  async function closeTab(group, entry) {
    if (!group.entries.includes(entry) || entry.closing) return;
    entry.closing = true;
    try {
      await api("agent/tab/close", { id: entry.id });
      remove(group, entry);
    } finally { entry.closing = false; }
  }

  function remove(group, entry) {
    const index = group.entries.indexOf(entry);
    if (index <= 0) return;
    group.entries.splice(index, 1);
    entry.tab?.tab.remove();
    entry.lifetime.abort();
    if (group.selected === entry) show(group, group.entries[index - 1]);
    if (group.agent === "codex") entry.panel.setCodex(false);
    else entry.panel.stop();
    changed();
  }

  function busy({ panel }) {
    return typeof panel.busy === "function" ? panel.busy() : panel.busy;
  }

  return {
    register, open, busy,
    close: (agent, entry) => closeTab(groups.get(agent), entry),
    closed(id) {
      for (const group of groups.values()) {
        const entry = group.entries.find((item) => item.id === id);
        if (entry) { remove(group, entry); return; }
      }
    },
    selected: (agent) => groups.get(agent)?.selected,
    entries: (agent) => groups.get(agent)?.entries || [],
    match: (agent, event) => groups.get(agent)?.entries.find((entry) => entry.panel.matches(event)),
    find: (agent, thread) => groups.get(agent)?.entries.find((entry) => entry.panel.current === thread),
    select(agent, entry) { show(groups.get(agent), entry); reveal(agent); },
    approval(agent, entry) {
      if (groups.get(agent).selected === entry) reveal(agent);
      else { entry.approval = true; render(groups.get(agent)); }
    },
    render(agent) { if (groups.has(agent)) render(groups.get(agent)); },
    clear() {
      for (const group of groups.values()) {
        for (const entry of group.entries.slice(1).reverse()) remove(group, entry);
      }
    },
  };
}
