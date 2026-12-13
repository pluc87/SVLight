import { button, element, modalChoice, report } from "./dom.js";
import { t } from "./i18n.js";
import { actionPopover } from "./action-popover.js";

// Each provider mounts just its selected pane. Detached panes still receive
// their own connection events and keep their drafts and bounded output.
export function conversationTabs({ api, reveal, changed, mounted, scope, linkedNumbers }) {
  const groups = new Map();
  const menu = actionPopover();

  function titleKey(group, entry) {
    return "vslight.threadName:" + JSON.stringify([scope(), group.agent, entry.panel.current]);
  }

  function customTitle(group, entry) {
    try { return entry.panel.current && localStorage.getItem(titleKey(group, entry)); }
    catch { return undefined; }
  }

  async function rename(group, entry) {
    if (!entry.panel.current) return;
    const key = titleKey(group, entry);
    const dialog = element("dialog", "", "result-dialog");
    const form = element("form");
    form.method = "dialog";
    const label = element("label", t("Renommer le fil"));
    const input = element("input");
    input.autofocus = true;
    input.maxLength = 100;
    input.value = customTitle(group, entry) || entry.panel.title || "";
    label.append(input);
    const save = element("button", t("Enregistrer"), "primary");
    save.value = "save";
    form.append(label, button(t("Annuler"), () => dialog.close()), save);
    dialog.append(form);
    document.body.append(dialog);
    try {
      if (await modalChoice(dialog) === "save") {
        const title = input.value.trim();
        if (title) localStorage.setItem(key, title);
        else localStorage.removeItem(key);
        render(group);
      }
    } finally { dialog.remove(); }
  }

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
    const shown = entries.filter((entry) => entry.id !== null || entry.panel.enabled || entry.panel.current);
    selected.body.classList.toggle("has-conversation-tabs", shown.length > 0);
    if (!shown.length) { strip.remove(); return; }
    const numbers = linkedNumbers(group.agent);
    for (const entry of entries) {
      if (!shown.includes(entry)) { entry.tab?.tab.remove(); continue; }
      if (!entry.tab) {
        const tab = element("div", "", "session-tab");
        const select = button("", () => { show(group, entry); reveal(group.agent); });
        tab.append(select);
        const close = button("×", () => closeTab(group, entry), "session-close", t("Fermer le fil"));
        tab.append(close);
        select.ondblclick = () => rename(group, entry).catch(report);
        tab.oncontextmenu = (event) => {
          event.preventDefault();
          menu.open(select, t("Conversations ouvertes"), [[t("Renommer le fil"), () => rename(group, entry), Boolean(entry.panel.current)],
            [t("Fermer le fil"), () => closeTab(group, entry)]], event);
        };
        entry.tab = { tab, select };
      }
      const { tab, select } = entry.tab;
      const number = numbers.get(entry.panel.current);
      const title = [number, customTitle(group, entry) || entry.panel.title || t(entry.id === null ? "Fil principal" : "Nouveau fil")].filter(Boolean).join(" · ");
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
      if (entry.id === null) {
        await entry.api(group.agent + "/stop", {});
        if (group.agent === "codex") entry.panel.setCodex(false);
        else entry.panel.stop();
        if (group.selected === entry && group.entries.length > 1) show(group, group.entries[1]);
        changed();
        return;
      }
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
    async restore(agent, thread, options) {
      const group = groups.get(agent);
      if (!group) return;
      const existing = group.entries.find(({ panel }) => panel.current === thread);
      if (existing) return existing;
      const [base] = group.entries;
      if (base.panel.enabled || base.panel.running || busy(base)) return open(agent, thread, { ...options, background: true });
      try {
        await base.panel.startTab(thread, options);
        render(group);
        return base;
      } catch (error) {
        await closeTab(group, base).catch(report);
        throw error;
      }
    },
    display(agent, entry) { show(groups.get(agent), entry); },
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
