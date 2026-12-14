import { button, element, modalChoice, report } from "./dom.js";
import { t } from "./i18n.js";
import { actionPopover } from "./action-popover.js";
import { agentPaneActions } from "./agent-pane-actions.js";
import "./agent-pane-actions.css";
import { conversationDraft } from "./conversation-draft.js";

const mainCloseLabel = () => t("La fermeture du fil principal est indisponible.", "Closing the main conversation is unavailable.");
const busyCloseLabel = () => t("Attends la fin du tour avant de fermer ce fil.");

// Each provider mounts just its selected pane. Detached panes still receive
// their own connection events and keep their drafts and bounded output.
export function conversationTabs({ api, reveal, changed, activityChanged, mounted, scope, linkedNumbers, closedConversation }) {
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
    const prompt = nodes.get(group.agent === "codex" ? "prompt" : group.agent + "-prompt");
    const draft = conversationDraft({
      agent: group.agent, prompt, report, signal: lifetime.signal,
      scope: worktree ? () => JSON.stringify([worktree, JSON.parse(scope())[1]]) : scope,
    });
    const entry = { id, body, lifetime, api: scoped, worktree, draft };
    entry.panel = group.create({
      lookup: (id) => nodes.get(id), signal: lifetime.signal, api: scoped,
      draft, worktree,
      isSelected: () => group.selected === entry,
      parallel: (thread, options) => open(group.agent, thread, { worktree, ...options }),
    });
    const control = (codex, acp) => nodes.get(group.agent === "codex" ? codex : group.agent + "-" + acp);
    entry.controls = {
      service: control("toggle-codex", "toggle"),
      compact: control("compact-codex", "compact"),
      interrupt: control("interrupt", "cancel"),
      approval: control("codex-approvals", "approvals"),
      progress: body.querySelector(".composer-progress"),
      actions: [
        { control: control("new-codex", "new") },
        { control: control("codex-history-button", "history-button") },
        { control: control("codex-diff-button", "diff-button") },
      ],
    };
    // Permission cards and command availability can change after the app
    // forwards an event, including while this particular pane is detached.
    const observer = new MutationObserver(() => {
      if (group.entries.includes(entry)) render(group);
    });
    for (const control of [entry.controls.compact, entry.controls.interrupt, entry.controls.service, entry.controls.progress,
      entry.controls.approval, ...entry.controls.actions.map(({ control }) => control)].filter(Boolean)) {
      observer.observe(control, {
        attributes: true, attributeFilter: ["hidden", "disabled"],
        childList: control === entry.controls.approval,
      });
    }
    lifetime.signal.addEventListener("abort", () => observer.disconnect(), { once: true });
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
    const threads = [];
    const numbers = linkedNumbers(group.agent);
    for (const entry of entries) {
      if (!visible(entry)) { entry.tab?.tab.remove(); continue; }
      if (!entry.tab) {
        const tab = element("div", "", "session-tab");
        const select = button("", () => selectFromPane(group, entry));
        tab.append(select);
        const close = button("×", () => closeFromPane(group, entry), "session-close");
        tab.append(close);
        select.ondblclick = () => rename(group, entry).catch(report);
        tab.oncontextmenu = (event) => {
          event.preventDefault();
          const actions = [[t("Renommer le fil"), () => rename(group, entry), Boolean(entry.panel.current)]];
          if (entry.id !== null) actions.push([t("Fermer le fil"), () => closeFromPane(group, entry), !closeBlock(entry)]);
          menu.open(select, t("Conversations ouvertes"), actions, event);
        };
        entry.tab = { tab, select, close };
      }
      const { tab, select, close } = entry.tab;
      const number = numbers.get(entry.panel.current || entry.recoverable?.id);
      const title = [number, customTitle(group, entry) || entry.panel.title || entry.recoverable?.title ||
        t(entry.id === null ? "Fil principal" : "Nouveau fil")].filter(Boolean).join(" · ");
      if (select.textContent !== title) select.textContent = select.title = title;
      if (entry === selected) select.setAttribute("aria-current", "true");
      else select.removeAttribute("aria-current");
      const waiting = pendingApproval(entry);
      const working = busy(entry);
      const unavailable = closeBlock(entry);
      tab.classList.toggle("conversation-busy", working && !waiting);
      tab.classList.toggle("conversation-approval", waiting);
      select.ariaLabel = waiting ? title + " · " + t("Autorisation requise", "Permission required") :
        working ? title + " · " + t("En cours", "In progress") : title;
      close.disabled = Boolean(unavailable);
      close.title = close.ariaLabel = unavailable || (t("Fermer le fil") + " · " + title);
      if (tab.parentElement !== strip) strip.append(tab);
      threads.push({
        id: entry.id, title, waiting, busy: working, closeUnavailable: unavailable,
        select: () => selectFromPane(group, entry),
        close: unavailable ? undefined : () => closeFromPane(group, entry),
      });
    }
    selected.body.classList.toggle("has-conversation-tabs", threads.length > 0);
    if (threads.length) {
      const sessions = selected.body.querySelector(".session-tabs:not(.conversation-tabs)");
      if (strip.parentElement !== sessions.parentElement) sessions.after(strip);
    } else strip.remove();
    renderPane(group, selected, threads);
    activityChanged?.();
  }

  function renderPane(group, entry, threads) {
    if (!entry.body.querySelector(":scope > .session-bar")) return;
    entry.pane ??= agentPaneActions(entry.body, { signal: entry.lifetime.signal });
    const running = entry.panel.enabled || entry.panel.running;
    entry.pane.render({
      project: entry.worktree?.split(/[\/]/).at(-1) || document.getElementById("status-workspace")?.textContent,
      active: entry.id, threads, ...entry.controls,
      rename: entry.panel.current ? () => rename(group, entry) : undefined,
      serviceLabel: running ? t("Arrêter le service de cet agent", "Stop this agent service") :
        t("Démarrer le service de cet agent", "Start this agent service"),
      interruptLabel: t("Interrompre le tour en cours", "Interrupt the current turn"),
    });
  }

  function visible(entry) {
    return entry.id !== null || entry.panel.enabled || entry.panel.current || entry.recoverable;
  }

  function pendingApproval(entry) {
    const approval = entry.controls.approval;
    return Boolean(approval && !approval.hidden && approval.querySelector(".pending-approval"));
  }

  function closeBlocked(entry) {
    return entry.closing || busy(entry) || pendingApproval(entry);
  }

  function closeBlock(entry) {
    if (entry.id === null) return mainCloseLabel();
    if (closeBlocked(entry)) return busyCloseLabel();
    return "";
  }

  function focusPane(entry) {
    if (entry.pane?.focusThreads()) return;
    const target = entry.tab?.select.isConnected ? entry.tab.select : entry.controls.service;
    target?.focus({ preventScroll: true });
  }

  function selectFromPane(group, entry) {
    if (!group.entries.includes(entry) || entry.closing) return;
    show(group, entry);
    reveal(group.agent);
    focusPane(entry);
  }

  async function closeFromPane(group, entry) {
    await closeTab(group, entry);
    if (document.activeElement === document.body) focusPane(group.selected);
  }

  function show(group, entry) {
    if (group.selected !== entry) {
      const previous = group.selected.body;
      group.selected.pane?.dismiss();
      entry.body.hidden = previous.hidden;
      previous.replaceWith(entry.body);
      group.selected = entry;
      mounted(group.agent, entry.body);
      entry.panel.restoreScroll();
      changed();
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
      if (entry) await closeTab(group, entry, false).catch(report);
      else await api("agent/tab/close", { id }).catch(report);
      throw error;
    }
  }

  async function closeTab(group, entry, explicit = true) {
    if (!group?.entries.includes(entry) || entry.closing) return;
    if (entry.id === null) throw Error(mainCloseLabel());
    const unavailable = explicit && closeBlock(entry);
    if (unavailable) throw Error(unavailable);
    entry.closing = true;
    const { agent } = group;
    const thread = entry.panel.current || entry.recoverable?.id;
    try {
      entry.draft.flush();
      await api("agent/tab/close", { id: entry.id });
      remove(group, entry);
      if (explicit && thread && !entry.worktree) {
        await closedConversation?.({ agent, id: thread });
      }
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
    register, open, busy, closeBlocked,
    activity() {
      let active = 0;
      let waiting = 0;
      for (const { entries } of groups.values()) {
        for (const entry of entries) {
          if (pendingApproval(entry)) {
            waiting++;
            active++;
          } else if (entry.controls.progress?.hidden === false) {
            active++;
          }
        }
      }
      return { active, waiting };
    },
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
        // A failed base restore may leave a partially started service.
        // Its cleanup is separate from the user-facing close action.
        try {
          base.draft.flush();
          await base.api(agent + "/stop", {});
          base.recoverable = undefined;
          if (agent === "codex") base.panel.setCodex(false);
          else base.panel.stop();
          if (group.selected === base && group.entries.length > 1) show(group, group.entries[1]);
          changed();
        } catch (cleanupError) { report(cleanupError); }
        throw error;
      }
    },
    display(agent, entry) { show(groups.get(agent), entry); },
    checkpointDrafts() {
      for (const { entries } of groups.values()) {
        for (const { draft } of entries) draft.flush();
      }
    },
    checkpoint() {
      return [...groups.values()].flatMap(({ agent, entries, selected }) => entries.flatMap((entry) => {
        if (entry.worktree) return [];
        const { panel } = entry;
        const active = agent === "codex" ? panel.writable : panel.running;
        if (panel.current && active) {
          entry.recoverable = { agent, id: panel.current, title: panel.title?.slice(0, 340) };
        } else if ((panel.current && entry.recoverable?.id !== panel.current) ||
            (active && panel.sessions?.current === null)) {
          entry.recoverable = undefined;
        }
        return entry.recoverable ? [{ ...entry.recoverable, selected: entry === selected }] : [];
      }));
    },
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
    },
    render(agent) { if (groups.has(agent)) render(groups.get(agent)); },
    clear() {
      for (const group of groups.values()) {
        group.entries[0].recoverable = undefined;
        for (const entry of group.entries.slice(1).reverse()) remove(group, entry);
      }
    },
  };
}
