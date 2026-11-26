import { createThreadExchange, enroll, exchangeBudget, initializeExchange, memberKey, unlink } from "./thread-exchange.js";

const $ = (id) => document.getElementById(id);
const pageSize = 40;

export function linkedThreads({ scope, current, available, open, name, enabled, deliver, busy, report }) {
  let selected;
  let view = "journal";
  let creating = false;
  let limit = pageSize;
  const timerDrafts = new Map();
  const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short" });
  const key = () => "vslight.linkedThreads:" + scope();
  const label = (member) => name(member.agent) + " · " + (member.title || member.id);

  function read(storage = key()) {
    const groups = JSON.parse(localStorage.getItem(storage) ?? "[]");
    if (!Array.isArray(groups) || groups.some((group) => !Array.isArray(group?.members) || !Array.isArray(group.notes))) {
      throw Error("Le format des fils liés est illisible.");
    }
    return groups;
  }

  function feedback(text = "", error = false) {
    const node = $("thread-feedback");
    node.textContent = text;
    node.hidden = !text;
    node.classList.toggle("linked-error", error);
  }

  async function mutate(storage, id, change) {
    const save = () => {
      const groups = read(storage);
      const before = JSON.stringify(groups);
      const result = change(groups.find((group) => group.id === id), groups);
      const after = JSON.stringify(groups);
      if (after !== before) localStorage.setItem(storage, after);
      return result;
    };
    return navigator.locks ? navigator.locks.request(storage, save) : save();
  }

  async function edit(task) {
    try {
      if (!enabled()) throw Error("Ouvre un dossier de confiance pour piloter les échanges.");
      await task();
      feedback();
      render();
      exchange.wake();
    } catch (error) { feedback(error.message, true); }
  }

  const exchange = createThreadExchange({
    key, read, mutate, enabled, deliver, busy, label, changed: render,
    failed(error) { feedback(error.message, true); report(error); },
  });

  function node(tag, text, className) {
    const entry = document.createElement(tag);
    entry.textContent = text;
    if (className) entry.className = className;
    return entry;
  }

  function button(text, run, className = "outline") {
    const entry = node("button", text, className);
    entry.type = "button";
    entry.onclick = run;
    return entry;
  }

  function options(select, items, value) {
    select.replaceChildren(...items);
    select.value = [...select.options].some((option) => option.value === value) ? value : "";
  }

  function renderMembers(group) {
    const list = $("thread-group-members");
    const active = document.activeElement;
    if (list.contains(active) && active.tagName === "INPUT") return;
    list.replaceChildren();
    const ex = group.exchange;
    const linked = new Set(group.members.map(memberKey));
    const displayed = current();
    $("thread-link-current").disabled = !enabled() || !displayed || linked.has(memberKey(displayed));
    $("thread-member-hint").textContent = displayed
      ? (linked.has(memberKey(displayed)) ? "Déjà lié · " : "Fil affiché · ") + label(displayed)
      : "Affiche un fil ou choisis-en un dans l’historique local.";
    const picker = $("thread-existing");
    const others = available().filter((member) => !linked.has(memberKey(member)));
    options(picker, [new Option("Choisir un autre fil…", ""),
      ...others.map((member) => new Option(label(member), memberKey(member)))], picker.value);
    $("thread-existing-form").hidden = !others.length;
    $("thread-add-existing").disabled = !enabled() || !picker.value;
    for (const member of group.members) {
      const id = memberKey(member);
      const card = node("div", "", "linked-participant");
      const row = node("div", "", "linked-member");
      const show = button(label(member), async () => {
        try { await open(member); }
        catch (error) { feedback(error.message, true); }
      });
      show.title = label(member);
      const remove = button("Délier", () => edit(async () => {
        await mutate(key(), group.id, (entry) => unlink(entry, id));
        timerDrafts.delete(group.id + id);
      }));
      remove.setAttribute("aria-label", "Délier " + label(member));
      remove.disabled = !enabled();
      row.append(show, remove);
      card.append(row);
      if (group.members.length > 1 && ex) card.append(timerForm(group, member));
      list.append(card);
    }
  }

  function timerForm(group, member) {
    const id = memberKey(member);
    const draftKey = group.id + id;
    const timer = group.exchange.timers[id];
    const queued = group.exchange.queue.some((job) => job.kind === "timer" && job.to === id);
    const form = node("form", "", "linked-timer");
    const minutes = node("input", "");
    minutes.type = "number";
    minutes.min = "1";
    minutes.max = "1440";
    minutes.required = true;
    minutes.placeholder = "min";
    minutes.value = timerDrafts.get(draftKey) ?? timer?.minutes ?? "";
    minutes.setAttribute("aria-label", "Minutes avant relance de " + label(member));
    minutes.oninput = () => timerDrafts.set(draftKey, minutes.value);
    const set = node("button", timer || queued ? "Réarmer" : "Armer la relance", "outline");
    set.type = "submit";
    set.disabled = minutes.disabled = !enabled();
    form.append(minutes, set);
    form.onsubmit = (event) => {
      event.preventDefault();
      const value = minutes.valueAsNumber;
      if (!Number.isInteger(value) || value < 1 || value > 1440) return;
      edit(async () => {
        await mutate(key(), group.id, (entry) => {
          if (!entry?.exchange || entry.members.length < 2 || !entry.members.some((item) => memberKey(item) === id)) {
            throw Error("Ce fil n’est plus lié au groupe.");
          }
          entry.exchange.queue = entry.exchange.queue.filter((job) => job.kind !== "timer" || job.to !== id);
          entry.exchange.timers[id] = { minutes: value, due: Date.now() + value * 60_000 };
        });
        timerDrafts.delete(draftKey);
        exchange.watch(group.id);
      });
    };
    if (timer || queued) {
      const cancel = button("Annuler", () => edit(async () => {
        await mutate(key(), group.id, (entry) => {
          delete entry.exchange.timers[id];
          entry.exchange.queue = entry.exchange.queue.filter((job) => job.kind !== "timer" || job.to !== id);
        });
        timerDrafts.delete(draftKey);
      }));
      cancel.setAttribute("aria-label", "Annuler la relance de " + label(member));
      cancel.disabled = !enabled();
      form.append(cancel, node("small", queued ? "Relance en attente" : "Prévue à " + date.format(timer.due), "linked-meta"));
    }
    return form;
  }

  function renderJournal(group) {
    const list = $("thread-messages");
    const scroll = list.scrollTop;
    const openCards = new Set([...list.querySelectorAll("details[open]")].map((item) => item.dataset.note));
    list.replaceChildren();
    const logs = view === "archive" ? group.notes : group.exchange?.journal || [];
    if (!logs.length) {
      list.append(node("span", view === "archive" ? "Aucune ancienne passation." :
        group.members.length < 2 ? "Lie deux fils pour lancer l’échange." : "Aucun échange pour le moment.", "linked-empty"));
    }
    for (const entry of logs.slice(-limit).reverse()) {
      const card = node("details", "", "linked-note");
      card.dataset.note = entry.id;
      const heading = node("summary", "");
      if (view === "archive") {
        heading.append(node("strong", entry.text.split(/\r?\n/, 1)[0], "linked-note-title"));
        card.append(heading, node("pre", entry.text, "linked-note-body"));
      } else {
        const from = group.members.find((member) => memberKey(member) === entry.from);
        const source = entry.kind === "intro" ? "Consigne" : entry.kind === "timer" ? "Minuterie" :
          entry.source || (from ? label(from) : "Un autre fil");
        const state = entry.error ? " · Échec" : entry.reply === undefined ? " · En cours" : entry.relayed ? " · Relais demandé" : "";
        heading.append(node("strong", entry.target, "linked-note-title"),
          node("span", source + state + " · " + date.format(entry.at), "linked-meta"));
        card.append(heading);
        if (entry.text) card.append(node("pre", entry.text, "linked-note-body"));
        if (entry.reply !== undefined) card.append(node("pre", entry.reply || "Aucun texte reçu.", "linked-note-body"));
        if (entry.relayed) card.append(node("p", "Relais vers " + entry.relayed, "linked-meta"));
        if (entry.error) card.append(node("p", entry.error, "linked-note-body"));
      }
      card.open = openCards.has(entry.id) || (view === "journal" && entry === logs.at(-1) && scroll === 0 && !openCards.size);
      list.append(card);
    }
    if (logs.length > limit) list.append(button("Afficher plus", () => { limit += pageSize; render(); }));
    list.scrollTop = scroll;
  }

  function render() {
    const panel = $("linked-threads");
    if (panel.hidden) return;
    const previousFocus = panel.contains(document.activeElement) ? document.activeElement : null;
    let groups;
    try { groups = read(); }
    catch (error) { feedback(error.message, true); return; }
    const group = groups.find((entry) => entry.id === selected) || groups.at(-1);
    const ex = group?.exchange;
    selected = group?.id;
    options($("thread-group"), groups.map((entry) => new Option(entry.name, entry.id)), selected);
    $("thread-group").hidden = !group;
    $("thread-empty-title").hidden = Boolean(group);
    $("thread-new-group").hidden = !group;
    $("thread-group-form").hidden = Boolean(group) && !creating;
    $("thread-views").hidden = !group;
    $("thread-run").hidden = !group || group.members.length < 2;
    $("thread-members-view").hidden = !group || view !== "members";
    $("thread-messages").hidden = Boolean(group) && view === "members";
    if (!group) {
      $("thread-messages").replaceChildren(node("span", "Crée un groupe pour relier des conversations.", "linked-empty"));
      return;
    }
    const active = enabled() && exchange.watched(group.id) && ex && !ex.paused;
    $("thread-toggle-run").textContent = active ? "Pause" : ex ? "Reprendre" : "Lancer l’échange";
    $("thread-toggle-run").disabled = !enabled();
    const pending = ex?.queue.length || 0;
    $("thread-run-state").textContent = ex?.paused === "limit" ? "Limite de tours atteinte" :
      ex?.paused === "interrupted" ? "Envoi interrompu" :
      active ? pending ? pending + " en attente" : ex.inFlight ? "En cours" : "À l’écoute" : "En pause";
    for (const tab of $("thread-views").querySelectorAll("button")) {
      const tabView = tab.dataset.threadView;
      tab.setAttribute("aria-pressed", String(view === tabView));
      if (tabView === "members") tab.textContent = "Fils (" + group.members.length + ")";
      if (tabView === "archive") tab.hidden = !group.notes.length;
    }
    if (view === "members") renderMembers(group);
    else renderJournal(group);
    if (previousFocus && !previousFocus.isConnected) {
      const tab = $("thread-views").querySelector('[aria-pressed="true"]');
      tab?.focus({ preventScroll: true });
    }
  }

  function link(member) {
    if (!member) return;
    edit(async () => {
      const id = selected;
      const count = await mutate(key(), id, (group) => {
        if (!group) throw Error("Le groupe n’est plus disponible.");
        enroll(group, member);
        return group.members.length;
      });
      if (count >= 2) {
        view = "journal";
        exchange.watch(id);
      }
    });
  }

  $("thread-toggle-run").onclick = () => edit(async () => {
    const id = selected;
    await mutate(key(), id, (group) => {
      if (!group || group.members.length < 2) return;
      initializeExchange(group);
      const ex = group.exchange;
      if (exchange.watched(id) && !ex.paused) ex.paused = "user";
      else {
        if (ex.remaining <= 0) ex.remaining = exchangeBudget;
        delete ex.paused;
      }
    });
    exchange.watch(id);
  });

  $("thread-views").onclick = (event) => {
    const next = event.target.closest("[data-thread-view]")?.dataset.threadView;
    if (!next) return;
    view = next;
    limit = pageSize;
    $("thread-messages").replaceChildren();
    feedback();
    render();
  };
  $("thread-group").onchange = (event) => {
    selected = event.target.value;
    creating = false;
    limit = pageSize;
    if (view === "archive") view = "journal";
    $("thread-messages").replaceChildren();
    feedback();
    render();
  };
  $("thread-new-group").onclick = () => {
    creating = !creating;
    render();
    if (creating) $("thread-group-name").focus();
  };
  $("thread-group-form").onsubmit = (event) => {
    event.preventDefault();
    edit(async () => {
      const input = $("thread-group-name");
      const title = input.value.trim();
      if (!title) return;
      selected = crypto.randomUUID();
      await mutate(key(), selected, (_, groups) => groups.push({ id: selected, name: title, members: [], notes: [] }));
      creating = false;
      view = "members";
      input.value = "";
    });
  };
  $("thread-link-current").onclick = () => link(current());
  $("thread-existing").onchange = (event) => { $("thread-add-existing").disabled = !enabled() || !event.target.value; };
  $("thread-existing-form").onsubmit = (event) => {
    event.preventDefault();
    link(available().find((member) => memberKey(member) === $("thread-existing").value));
  };
  window.addEventListener("storage", (event) => {
    if (event.key === key()) { render(); exchange.wake(); }
  });
  return { render };
}
