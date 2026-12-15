import { assignAliases, answerDecision, automaticTasks, automaticWorkerModes, automaticWorkerRequests, canExchange, clearDecisions, createThreadExchange, enroll, initializeExchange, launchWorker, memberKey, missionLimit, pendingWorker, relayBlockedUntil, relayHourlyLimit, resolveHeldRelay, retryDelivery, setAutomaticTasks, setCoordinator, setMission, unboundDecision, unlink, workerNames } from "./thread-exchange.js";
import { coordinatorUserPrompt } from "./thread-exchange.js";
import { t, uiLocale } from "./i18n.js";
import { missionReviewer } from "./mission-reviewer.js";
import { deliveryStatus, needsResolution } from "./thread-delivery.js";
import { threadStore } from "./thread-store.js";
import { codexHistoryEvent, deferredCodexHistory } from "./thread-receipts.js";

const $ = (id) => document.getElementById(id);
const pageSize = 40;

export function linkedThreads({ api, scope, current, available, open, openWorker, closureMode, closeThread, titlesChanged, name, enabled, allowAutomaticWorkers, deliver, busy, dispatchKey, coordinatorPanes, report }) {
  let selected;
  let view = "journal";
  let creating = false;
  let confirmingClear;
  let limit = pageSize;
  const timerDrafts = new Map();
  const coordinatorViews = new WeakMap();
  const decisionDrafts = new Map();
  const openingScopes = new Set();
  let date;
  let dateLocale;
  const formatDate = (time) => {
    const locale = uiLocale();
    if (locale !== dateLocale) {
      date = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
      dateLocale = locale;
    }
    return date.format(time);
  };
  const key = () => "vslight.linkedThreads:" + scope();
  const label = (member) => name(member.agent) + " · " + (member.title || member.id);
  const missionInput = $("thread-mission");
  const creationMission = $("thread-group-mission");
  missionInput.maxLength = creationMission.maxLength = missionLimit;
  let missionGroup;
  let savedMission = "";

  function updateMissionButton() {
    $("thread-save-mission").disabled = !enabled() || missionInput.value.trim() === savedMission;
  }

  function renderMission(group) {
    const mission = group.mission || "";
    if (missionGroup !== group.id || missionInput.value.trim() === savedMission) missionInput.value = mission;
    missionGroup = group.id;
    savedMission = mission;
    missionInput.disabled = !enabled();
    updateMissionButton();
  }

  const { read, refresh, mutate } = threadStore({ api, key, enabled, normalize: assignAliases, report,
    changed() { refreshRelayBadge(); render(); titlesChanged(); },
  });

  function workers(agent) {
    const entries = new Map();
    try {
      for (const group of read().reverse()) {
        for (const member of [...group.members].reverse()) {
          if (member.agent === agent && member.createdAsWorker && !entries.has(member.id)) {
            entries.set(member.id, { id: member.id, title: member.title, context: [group.name, member.alias].filter(Boolean).join(" · ") });
          }
        }
      }
    } catch { /* The linked threads panel reports unreadable storage. */ }
    return [...entries.values()];
  }

  function feedback(text = "", error = false) {
    const node = $("thread-feedback");
    node.textContent = text;
    node.hidden = !text;
    node.classList.toggle("linked-error", error);
  }

  function heldCount(group) {
    return group.exchange?.queue.filter(job => job.repeatHeld || relayBlockedUntil(group, job)).length || 0;
  }

  function pendingCounts(group) {
    const opening = new Set(automaticWorkerRequests(group).map(({ id }) => id));
    const workers = group.exchange?.workers?.filter(item => !item.worker && !item.dismissed &&
      !opening.has(item.id)).length || 0;
    const decisions = group.exchange?.decisions?.filter(item => !item.answer) || [];
    const questions = decisions.filter(item => !item.closeTarget).length;
    return { questions, total: decisions.length + workers };
  }

  function refreshRelayBadge() {
    const control = $("agent-threads");
    let total = 0, failures = 0, held = 0;
    try {
      for (const group of read()) {
        held += heldCount(group);
        total += pendingCounts(group).total;
        failures += group.exchange?.journal?.filter((item) => item.error && !item.retried).length || 0;
      }
    } catch { /* The overlay reports invalid persisted data. */ }
    if (total) control.dataset.pendingWorkers = String(total);
    else delete control.dataset.pendingWorkers;
    const shortcut = $("status-decisions");
    const caption = t("Décisions") + " (" + total + ")";
    if (shortcut.textContent !== caption) shortcut.textContent = caption;
    shortcut.hidden = !total;
    shortcut.title = t("Décisions en attente");
    control.toggleAttribute("data-relay-failed", Boolean(failures || held));
    control.title = [
      t("Fils liés"),
      held ? t("Relais retenus") + " (" + held + ")" : "",
      total ? t("Décisions en attente") + " (" + total + ")" : "",
      failures ? t("Échanges à vérifier") + " (" + failures + ")" : "",
    ].filter(Boolean).join(" · ");
    control.setAttribute("aria-label", control.title);
  }

  async function edit(task, onError = (error) => feedback(error.message, true)) {
    try {
      if (!enabled()) throw Error("Ouvre un dossier de confiance pour piloter les échanges.");
      await task();
      feedback();
      refreshRelayBadge();
      render();
      wake();
    } catch (error) { onError(error); }
  }

  const exchange = createThreadExchange({
    key, read, refresh, mutate, enabled, deliver, busy, dispatchKey, label,
    changed() { refreshRelayBadge(); render(); openAutomaticWorkers(); },
    failed(error) { feedback(error.message, true); report(error); },
  });
  const reviewer = missionReviewer({ api, key, read, refresh, mutate, enabled, report,
    changed() { refreshRelayBadge(); render(); wake(); },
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
    renderMission(group);
    const input = $("thread-limit");
    if (input.dataset.group !== group.id || input.dataset.saved !== String(relayHourlyLimit(group))) {
      input.dataset.group = group.id;
      input.value = input.dataset.saved = String(relayHourlyLimit(group));
    }
    input.disabled = $("thread-limit-save").disabled = !enabled();
    $("thread-limit-label").textContent = t("Relais par paire et par heure");
    $("thread-limit-save").textContent = t("Enregistrer");
    $("thread-limit-hint").textContent = t("De 1 à 500, les deux sens confondus. Le troisième relais identique dans le même sens en dix minutes attend votre validation.");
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
      const alias = node("input", "");
      alias.value = member.alias;
      alias.maxLength = 24;
      alias.setAttribute("aria-label", t("Alias du fil") + " " + label(member));
      alias.title = t("Alias du fil");
      alias.disabled = !enabled();
      alias.onchange = () => edit(async () => {
        const value = alias.value.trim().toUpperCase();
        await mutate(key(), group.id, (entry) => {
          if (!/^[A-Z][A-Z0-9-]{0,23}$/.test(value) || value === "TOUS" ||
              entry.members.some((item) => memberKey(item) !== id && item.alias === value)) {
            alias.value = member.alias;
            throw Error(t("Alias invalide ou déjà utilisé."));
          }
          const target = entry.members.find((item) => memberKey(item) === id);
          if (target) target.alias = value;
        });
      });
      remove.setAttribute("aria-label", "Délier " + label(member));
      remove.disabled = !enabled();
      row.append(show, alias, remove);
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
        exchange.wake();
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
      form.append(cancel, node("small", queued ? t("Relance en attente") : t("Prochaine relance") + " · " + formatDate(timer.due), "linked-meta"));
    }
    return form;
  }

  function appendJobText(card, job) {
    if (job.decision?.question) {
      card.append(node("strong", t("Question d’origine")), node("pre", job.decision.question, "linked-note-body"),
        node("strong", t("Réponse de Luc")));
    }
    if (job.text) card.append(node("pre", job.text, "linked-note-body"));
  }

  function resend(group, entry, onError) {
    if (!window.confirm(t("Le destinataire a pu accepter ce message. Un renvoi peut déclencher une deuxième exécution. Renvoyer ?",
      "The recipient may have accepted this message. Resending may run it twice. Resend?"))) return;
    edit(() => mutate(key(), group.id, (current) => retryDelivery(current, entry.id, entry.attemptId)), onError);
  }

  function journalState(entry) {
    if (entry.verified) return t("Vérification terminée", "Verification closed");
    if (entry.phase === "interrupted" && entry.evidence) {
      return t("Remise confirmée · résultat à vérifier", "Delivery confirmed · result needs verification");
    }
    if (entry.phase === "uncertain" || entry.phase === "interrupted") return deliveryStatus(entry.phase);
    if (entry.cancelled || entry.phase === "cancelled") return t("Tour annulé");
    if (entry.reply !== undefined && entry.error) return t("Réponse reçue · erreur de transmission");
    if (entry.reply !== undefined) return t("Répondu");
    if (entry.error) return t("Échec");
    return entry.delivered ? t("Remis") : t("Envoi en cours");
  }

  function renderJournal(group) {
    const list = $("thread-messages");
    const scroll = list.scrollTop;
    const openCards = new Set([...list.querySelectorAll("details[open]")].map((item) => item.dataset.note));
    list.replaceChildren();
    const ex = group.exchange;
    const waiting = view === "journal" ? ex?.queue || [] : [];
    for (const job of waiting) {
      const member = group.members.find((item) => memberKey(item) === job.to);
      if (!member) continue;
      const card = node("details", "", "linked-note");
      card.dataset.note = job.id;
      const heading = node("summary", "");
      const until = relayBlockedUntil(group, job);
      const title = (job.kind === "task" ? t("Tâche") + " · " : "") + label(member);
      const state = job.repeatHeld ? t("Répétition à valider") : until ? t("Plafond atteint jusqu’à") + " " + formatDate(until) :
        deliveryStatus(job.block) || t("En file");
      heading.append(node("strong", title, "linked-note-title"),
        node("span", state + (job.lastEvent ? " · " + formatDate(job.lastEvent) : ""), "linked-meta"));
      card.append(heading);
      appendJobText(card, job);
      if (job.repeatHeld || until) {
        heading.classList.add("relay-held");
        const source = group.members.find(item => memberKey(item) === job.from);
        heading.prepend(node("span", (source?.alias || "") + " → " + member.alias));
        const resolve = approve => edit(() => mutate(key(), group.id, current => resolveHeldRelay(current, job.id, approve)));
        if (enabled()) card.append(button(t("Autoriser ce relais une fois"), () => resolve(true)),
          button(t("Annuler ce relais"), () => resolve(false)));
      }
      if (job.block && enabled()) card.append(button(t("Ouvrir le fil", "Open thread"), () => open(member).catch(report)));
      card.open = openCards.has(job.id);
      list.append(card);
    }
    const logs = view === "archive" ? group.notes : ex?.journal || [];
    if (!logs.length && !waiting.length) {
      list.append(node("span", view === "archive" ? "Aucune ancienne passation." :
        !canExchange(group) ? "Lie deux fils pour lancer l’échange." : "Aucun échange pour le moment.", "linked-empty"));
    }
    const recent = new Set(logs.slice(-limit));
    const visible = logs.filter((entry) => recent.has(entry) || (view === "journal" && needsResolution(entry)));
    for (const entry of visible.reverse()) {
      const card = node("details", "", "linked-note");
      card.dataset.note = entry.id;
      const heading = node("summary", "");
      if (view === "archive") {
        heading.append(node("strong", entry.text.split(/\r?\n/, 1)[0], "linked-note-title"));
        card.append(heading, node("pre", entry.text, "linked-note-body"));
      } else {
        const from = group.members.find((member) => memberKey(member) === entry.from);
        const source = entry.kind === "mission" ? t("Objectif commun") :
          ["intro", "coordinator"].includes(entry.kind) ? "Consigne" : entry.kind === "timer" ? "Minuterie" : entry.kind === "decision" ? "Luc" :
          entry.source || (from ? label(from) : "Un autre fil");
        const title = (entry.kind === "task" ? t("Tâche") + " · " : "") + entry.target;
        heading.append(node("strong", title, "linked-note-title"),
          node("span", source + " · " + journalState(entry) + " · " + formatDate(entry.lastEvent ?? entry.at), "linked-meta"));
        card.append(heading);
        appendJobText(card, entry);
        if (entry.attemptId) card.append(node("p", t("Message", "Message") + " " + entry.id +
          " · " + t("Tentative", "Attempt") + " " + entry.attemptId, "linked-meta"));
        if (deliveryStatus(entry.block)) card.append(node("p", deliveryStatus(entry.block), "linked-meta"));
        if (entry.reply !== undefined) card.append(node("pre", entry.reply || "Aucun texte reçu.", "linked-note-body"));
        if (entry.relayed) card.append(node("p", "Relais vers " + entry.relayed, "linked-meta"));
        if (entry.error) card.append(node("p", t(entry.error), "linked-note-body"));
        if (needsResolution(entry) && enabled()) {
          const member = group.members.find((item) => memberKey(item) === entry.to);
          if (member) card.append(button(t("Ouvrir le fil", "Open thread"), () => open(member).catch(report)));
          if (member && !unboundDecision(entry)) card.append(button(t("Renvoyer", "Resend"), () => resend(group, entry)));
          card.append(button(t("Clore la vérification", "Close verification"), () => edit(() =>
            mutate(key(), group.id, (current) => {
              const live = current?.exchange?.journal.find((item) =>
                item.id === entry.id && item.attemptId === entry.attemptId && needsResolution(item));
              if (live) live.verified = Date.now();
            }))));
        }
      }
      card.open = openCards.has(entry.id);
      list.append(card);
    }
    if (logs.length > limit) list.append(button("Afficher plus", () => { limit += pageSize; render(); }));
    list.scrollTop = scroll;
  }

  function closureState(group, item) {
    const id = item?.closeTarget;
    const target = group?.members.find(member => memberKey(member) === id);
    if (!target || item.answer || item.from !== group.coordinator || id === group.coordinator) {
      return { blocked: true, reason: "Cette décision n’est plus disponible." };
    }
    const ex = group.exchange;
    const mode = closureMode(target);
    const involves = job => job.to === id || job.from === id;
    const active = new Set(Array.isArray(ex.inFlight) ? ex.inFlight : [ex.inFlight]);
    if (ex.queue.some(job => job.kind !== "intro" && involves(job)) ||
        ex.journal.some(job => active.has(job.id) && involves(job)) ||
        ex.decisions.some(entry => !entry.answer && entry.from === id) || ex.timers[id] ||
        ex.workers?.some(request => !request.worker && request.to === id)) {
      return { target, mode, blocked: true, reason: "Ce fil a encore un relais, une question ou une relance en attente." };
    }
    if (mode === "busy") return { target, mode, blocked: true, reason: "Un tour ou une autorisation est en cours sur ce fil." };
    if (mode === "main") return { target, mode, reason: "Fil principal. Le délier le retire du groupe et laisse son service ouvert." };
    if (mode === "absent") return { target, mode, reason: "Ce fil n’est pas ouvert ici. Le délier ne ferme aucune autre fenêtre." };
    return { target, mode };
  }

  function renderDecisions(group) {
    const list = $("thread-messages");
    if (list.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") return;
    list.replaceChildren();
    appendDecisions(list, group);
  }

  function workerDelivery(group, request) {
    if (!request.worker) return;
    const matches = (job) => job.workerRequest === request.id || (!job.workerRequest && job.kind === "task" &&
      job.to === request.worker && job.from === request.from && job.text === request.text);
    const queued = group.exchange.queue.find(matches);
    const delivery = group.exchange.journal.findLast(matches);
    const state = queued ? deliveryStatus(queued.block) || t("En file") : delivery ? journalState(delivery) : "";
    return { queued, delivery, state };
  }

  function visibleWorker(group, item) {
    if (item.dismissed || item.from !== group.coordinator) return false;
    if (!item.worker) return true;
    const { state, queued, delivery } = workerDelivery(group, item);
    return Boolean(state && (queued || (delivery?.reply === undefined && !delivery?.retried)));
  }

  function appendDecisions(list, group, pendingOnly = false, onError) {
    const questions = document.createDocumentFragment();
    const closures = document.createDocumentFragment();
    const history = document.createDocumentFragment();
    const opening = new Set(automaticWorkerRequests(group).map(({ id }) => id));
    const decisions = (group.exchange?.decisions || []).filter((item) => !pendingOnly || !item.answer);
    const workers = (group.exchange?.workers || []).filter((item) =>
      pendingOnly ? visibleWorker(group, item) : !item.dismissed);
    if (!decisions.length && !workers.length) list.append(node("p", t("Aucune décision en attente."), "linked-empty"));
    for (const request of workers.slice().reverse()) {
      const card = node("details", "", "linked-note");
      card.dataset.note = request.id;
      const title = request.to
        ? t(request.worker ? "Tâche mise en file pour" : "Tâche proposée pour") + " " + request.alias
        : request.worker ? t("Couloir ouvert") + " · " + workerNames[request.provider || "codex"] + " · " + request.alias
          : t("Couloir demandé") + " · " + workerNames[request.provider || "codex"];
      const brief = request.text.replace(/\s+/g, " ").trim();
      const intensity = request.effort ? " · " + t("Intensité") + " " + request.effort : "";
      card.append(node("summary", title + intensity + " · " + brief.slice(0, 105) + (brief.length > 105 ? "…" : "")),
        node("pre", request.text, "linked-note-body"));
      if (request.worker) {
        const member = group.members.find((item) => memberKey(item) === request.worker);
        if (member) card.append(button(t("Afficher le couloir"), () => open(member).catch(report)));
        const { queued, delivery, state } = workerDelivery(group, request);
        if (state) card.append(node("p", state, "linked-meta"));
        if (!queued && delivery?.error) {
          card.append(node("p", delivery.error, "linked-error"));
          if (member && needsResolution(delivery) && enabled()) card.append(button(t("Renvoyer", "Resend"), () => resend(group, delivery, onError)));
        }
      } else {
        const ignore = button(t("Ignorer"), () => edit(async () => {
          const storage = key();
          if (!navigator.locks) throw Error(t("Le partage entre fenêtres est indisponible dans cette WebView."));
          await navigator.locks.request(storage + ":worker-group:" + group.id, () => mutate(storage, group.id, (live) => {
            const requests = live?.exchange?.workers;
            const index = requests?.findIndex(item => item.id === request.id && !item.worker) ?? -1;
            if (index < 0) throw Error(t("Cette demande de couloir n’est plus disponible."));
            requests.splice(index, 1);
          }));
        }, onError));
        ignore.disabled = !enabled();
        card.append(ignore);
        const mode = !request.to && automaticTasks(group) && automaticWorkerModes[request.provider || "codex"];
        if (mode) card.append(node("p", t("Mode du nouveau couloir") + " · " + t(mode.label), "linked-meta"));
        if (opening.has(request.id)) {
          card.append(node("p", t("Ouverture automatique…"), "linked-meta"));
          list.append(card);
          continue;
        }
        if (request.autoError) card.append(node("p", request.autoError, "linked-error"));
        let level;
        if (!request.to) {
          const field = node("label", t("Intensité") + " ");
          level = node("select", "");
          options(level, [["", "Par défaut"], ["low", "Faible"], ["medium", "Moyenne"], ["high", "Élevée"],
            ["xhigh", "Très élevée"], ["max", "Maximale"]].map(([value, name]) => new Option(t(name), value)), request.effort);
          field.append(level);
          card.append(field);
        }
        const launch = button(t(request.to ? "Approuver et envoyer la tâche" : "Ouvrir le couloir et envoyer la tâche"), () => {
          launch.disabled = true;
          edit(() => approveWorker(group.id, request.id, pendingOnly, key(), false, level?.value), onError).finally(() => { launch.disabled = false; });
        });
        launch.disabled = !enabled() || !pendingWorker(group, request.id);
        card.append(launch);
      }
      list.append(card);
    }
    for (const decision of decisions.slice().reverse()) {
      const member = group.members.find((item) => memberKey(item) === decision.from);
      const card = node("div", "", "linked-note");
      card.dataset.decision = decision.id;
      const target = group.members.find(entry => memberKey(entry) === decision.closeTarget);
      const author = member?.alias || t("Auteur délié");
      const heading = decision.closeTarget ? [target?.alias || decision.closeAlias, target && label(target), t("Demande de") + " " + author] :
        [decision.personal && t("Confirmation personnelle"), author, member && label(member)];
      card.append(node("strong", [...heading, decision.id.slice(0, 8)].filter(Boolean).join(" · ")),
        node("p", decision.question));
      if (decision.updated) card.append(node("small", t("Question mise à jour"), "linked-meta"));
      if (decision.answer) {
        card.append(node("p", decision.ignored ? t(decision.answer) :
          decision.withdrawn ? t("Retirée par le coordinateur") + " · " + decision.answer :
          decision.closeTarget ? t(decision.answer) : decision.answer));
        if (member && !decision.withdrawn && !decision.closeTarget && !decision.answeredWithContext && enabled()) {
          card.append(button(t("Renvoyer avec la question"), () => edit(() =>
            mutate(key(), group.id, (entry) => answerDecision(entry, decision.id, decision.answer, decision)), onError)));
        }
      } else if (decision.closeTarget) {
        const state = closureState(group, decision);
        const unlinkOnly = state.mode === "main" || state.mode === "absent";
        const title = unlinkOnly ? "Délier uniquement" : "Fermer et délier le fil";
        const alias = state.target?.alias || decision.closeAlias;
        if (state.reason) card.append(node("p", t(state.reason), "linked-meta"));
        const close = button(t(title) + " · " + alias, () => edit(() => mutate(key(), group.id, async (live) => {
          const item = live?.exchange?.decisions?.find(({ id }) => id === decision.id);
          const next = closureState(live, item);
          if (!enabled() || next.blocked || next.mode !== state.mode || item.closeTarget !== decision.closeTarget) {
            throw Error(t(next.blocked ? next.reason : "Cette décision n’est plus disponible."));
          }
          if (!unlinkOnly) await closeThread(next.target);
          unlink(live, item.closeTarget);
          item.answer = unlinkOnly ? "Fil délié sans fermeture." : "Fil fermé et délié.";
        }), onError));
        close.disabled = !enabled() || state.blocked;
        card.append(close);
      } else if (member) {
        const form = node("form", "", "linked-decision");
        const answer = node("textarea", "");
        answer.placeholder = t("Ta décision…");
        answer.setAttribute("aria-label", t("Ta décision…"));
        answer.required = true;
        answer.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
        answer.title = t("Envoyer avec Ctrl+Entrée");
        answer.maxLength = 4000;
        answer.disabled = !enabled();
        answer.value = decisionDrafts.get(decision.id) || "";
        answer.onblur = () => setTimeout(() => {
          const current = read(key()).find(({ id }) => id === group.id)?.exchange?.decisions
            ?.find(({ id }) => id === decision.id);
          if (!current || current.answer) render();
        }, 0);
        answer.oninput = () => {
          if (decisionDrafts.size >= 80) decisionDrafts.delete(decisionDrafts.keys().next().value);
          decisionDrafts.set(decision.id, answer.value);
        };
        const send = node("button", t("Envoyer la décision"), "outline");
        send.title = t("Envoyer avec Ctrl+Entrée");
        send.disabled = !enabled();
        form.append(answer, send);
        answer.onkeydown = (event) => {
          if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (!send.disabled) form.requestSubmit();
        };
        form.onsubmit = (event) => {
          event.preventDefault();
          const text = answer.value.trim();
          if (!text || send.disabled) return;
          send.disabled = true;
          edit(async () => {
            await mutate(key(), group.id, (entry) => answerDecision(entry, decision.id, text, decision));
            decisionDrafts.delete(decision.id);
            answer.blur();
          }, onError).finally(() => { send.disabled = !enabled(); });
        };
        card.append(form);
      }
      if (!decision.answer) {
        const ignore = button(t("Ignorer"), () => edit(async () => {
          await mutate(key(), group.id, (live) => {
            const item = live?.exchange?.decisions?.find(({ id }) => id === decision.id);
            if (!item || item.answer || item.revision !== decision.revision || item.question !== decision.question) {
              throw Error(t("Cette décision n’est plus disponible."));
            }
            item.answer = item.closeTarget ? "Fermeture ignorée." : "Question ignorée.";
            item.ignored = true;
            item.withdrawn = true;
          });
          decisionDrafts.delete(decision.id);
        }, onError));
        ignore.disabled = !enabled();
        card.append(ignore);
      }
      (decision.answer ? history : decision.closeTarget ? closures : questions).append(card);
    }
    list.prepend(questions, closures);
    list.append(history);
  }

  function renderCoordinatorPanes(groups) {
    for (const { body, member } of coordinatorPanes()) {
      const led = member ? groups.filter((group) => group.coordinator === memberKey(member)) : [];
      const pending = led.map((group) => ({
        group,
        questions: group.exchange?.decisions?.filter((item) => !item.answer) || [],
        proposals: group.exchange?.workers?.filter((item) => visibleWorker(group, item)) || [],
      })).filter(({ questions, proposals }) => questions.length || proposals.length);
      let pane = coordinatorViews.get(body);
      if (!pending.length || !enabled()) {
        if (pane) { pane.details.hidden = true; pane.signature = undefined; }
        continue;
      }
      if (!pane) {
        const details = node("details", "", "coordinator-decisions");
        const heading = node("summary", "");
        const list = node("div", "", "coordinator-decision-list");
        const error = node("p", "", "linked-error");
        error.hidden = true;
        error.setAttribute("role", "alert");
        details.append(heading, error, list);
        body.querySelector(".conversation").before(details);
        pane = { details, heading, list, error };
        coordinatorViews.set(body, pane);
      }
      pane.details.hidden = false;
      const total = pending.reduce((sum, { questions, proposals }) => sum + questions.length + proposals.length, 0);
      pane.heading.textContent = t("Décisions en attente") + " (" + total + ")";
      const signature = JSON.stringify([document.documentElement.lang, pending.map(({ group, questions, proposals }) =>
        [group.id, group.name, group.exchange.paused, automaticTasks(group),
          automaticWorkerRequests(group).map(({ id }) => id), questions,
          questions.filter(item => item.closeTarget).map(item => closureState(group, item).reason),
          proposals.map((request) => [request, workerDelivery(group, request)])])]);
      if (pane.signature === signature || pane.list.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA") continue;
      pane.signature = signature;
      pane.error.hidden = true;
      pane.list.replaceChildren();
      for (const { group } of pending) {
        const section = node("section", "", "coordinator-decision-group");
        section.append(node("strong", group.name));
        appendDecisions(section, group, true, (error) => {
          pane.error.textContent = error.message;
          pane.error.hidden = false;
          report(error);
        });
        pane.list.append(section);
      }
    }
  }

  async function approveWorker(groupId, id, background, storage = key(), automaticOpening = false, selectedEffort) {
    if (!navigator.locks) throw Error(t("Le partage entre fenêtres est indisponible dans cette WebView."));
    await navigator.locks.request(storage + ":worker-group:" + groupId, async () => {
      await refresh(storage);
      const group = read(storage).find((group) => group.id === groupId);
      const request = pendingWorker(group, id);
      const active = () => enabled() && key() === storage;
      if (automaticOpening && (!active() || !group || !automaticWorkerRequests(group).includes(request))) return;
      if (!request || !active()) throw Error(t("Cette demande de couloir n’est plus disponible."));
      const automatic = automaticTasks(group);
      const mode = automatic ? automaticWorkerModes[request.provider || "codex"] : undefined;
      let opened;
      try {
        const effort = (selectedEffort ?? request.effort) || undefined;
        opened = request.to ? undefined : await openWorker(request.provider || "codex", request.text, mode?.value, background, effort);
        await mutate(storage, groupId, (group) => {
          if (!active()) throw Error(t("Cette demande de couloir n’est plus disponible."));
          if (opened && automatic !== automaticTasks(group)) throw Error(t("Le réglage Tâches auto a changé. Vérifie le mode du couloir puis rouvre-le."));
          if (automaticOpening && (!group || !automaticWorkerRequests(group).some((item) => item.id === id))) {
            throw Error(t("Cette demande de couloir n’est plus disponible."));
          }
          const pending = pendingWorker(group, id);
          launchWorker(group, id, opened?.member);
          if (opened) pending.effort = effort;
        });
      } catch (error) {
        await opened?.close().catch(report);
        if (!automaticOpening) throw error;
        if (active()) await mutate(storage, groupId, (group) => {
          const current = pendingWorker(group, id);
          if (current && automaticTasks(group)) current.autoError = error.message;
        });
      }
    });
  }

  async function openAutomaticWorkers() {
    const storage = key();
    if (!enabled() || !allowAutomaticWorkers() || !navigator.locks || openingScopes.has(storage)) return;
    openingScopes.add(storage);
    try {
      await refresh(storage);
      while (enabled() && key() === storage) {
        const group = read(storage).find((entry) => automaticWorkerRequests(entry).length);
        if (!group) break;
        const [request] = automaticWorkerRequests(group);
        await approveWorker(group.id, request.id, true, storage, true);
        refreshRelayBadge();
        render();
        exchange.wake();
      }
    } catch (error) { report(error); }
    finally { openingScopes.delete(storage); }
  }

  function wake() {
    exchange.wake();
    openAutomaticWorkers();
  }

  async function show() {
    const storage = key();
    const panel = $("linked-threads");
    const prioritize = () => {
      if (panel.hidden || key() !== storage) return;
      const groups = read();
      const candidates = groups.filter(group => pendingCounts(group).total);
      const target = candidates.find(group => group.id === selected && pendingCounts(group).questions) ||
        candidates.find(group => pendingCounts(group).questions) || candidates.find(group => group.id === selected) || candidates[0];
      if (target) {
        selected = target.id;
        view = "decisions";
        creating = false;
        confirmingClear = undefined;
        $("thread-messages").scrollTop = 0;
      }
      refreshRelayBadge();
      render();
    };
    try {
      prioritize();
      if (!enabled()) return;
      const initialGroup = selected, initialView = view;
      await refresh(storage);
      if ((!initialGroup || selected === initialGroup) && view === initialView && !creating && !panel.contains(document.activeElement)) prioritize();
    } catch (error) {
      if (!panel.hidden && storage === key()) feedback(error.message, true);
    }
  }

  function render() {
    const panel = $("linked-threads");
    let groups;
    try { groups = read(); }
    catch (error) { feedback(error.message, true); return; }
    renderCoordinatorPanes(groups);
    if (panel.hidden) { confirmingClear = undefined; return; }
    const previousFocus = panel.contains(document.activeElement) ? document.activeElement : null;
    const group = groups.find((entry) => entry.id === selected) || groups.at(-1);
    const ex = group?.exchange;
    selected = group?.id;
    reviewer.render(group);
    options($("thread-group"), groups.map(entry => {
      const count = pendingCounts(entry).total;
      return new Option(entry.name + (count ? " · " + t("Décisions") + " (" + count + ")" : ""), entry.id);
    }), selected);
    $("thread-group").hidden = !group;
    $("thread-empty-title").hidden = Boolean(group);
    $("thread-new-group").hidden = !group;
    $("thread-group-form").hidden = Boolean(group) && !creating;
    $("thread-views").hidden = !group;
    const coordinator = $("thread-coordinator");
    $("thread-coordinator-row").hidden = !group?.members.length;
    coordinator.disabled = !enabled();
    options(coordinator, [new Option(t("Sans coordinateur"), ""), ...(group?.members || []).map((member) =>
      new Option(member.alias + " · " + label(member), memberKey(member)))], group?.coordinator);
    $("thread-auto-task-control").hidden = !group?.coordinator;
    $("thread-auto-task").checked = automaticTasks(group);
    $("thread-auto-task").disabled = !enabled();
    $("thread-auto-task-label").textContent = t("Tâches auto");
    $("thread-auto-task-control").title = t("Le coordinateur peut envoyer de nouvelles tâches aux fils de ce groupe sans validation.");
    const clear = $("thread-clear-decisions");
    clear.hidden = view !== "decisions" || !(ex?.decisions?.some(item => item.answer) || ex?.workers?.some(item => item.worker && !item.dismissed));
    clear.disabled = !enabled();
    clear.textContent = t(confirmingClear === selected ? "Confirmer" : "Vider l’historique des décisions");
    clear.setAttribute("aria-label", t(confirmingClear === selected ? "Confirmer le vidage des décisions" : "Vider l’historique des décisions"));
    clear.title = t("Les questions et les propositions en attente sont conservées.");
    $("thread-run").hidden = !group || !canExchange(group);
    $("thread-members-view").hidden = !group || view !== "members";
    $("thread-messages").hidden = Boolean(group) && view === "members";
    if (!group) {
      $("thread-messages").replaceChildren(node("span", "Crée un groupe pour relier des conversations.", "linked-empty"));
      return;
    }
    const active = enabled() && ex && !ex.paused;
    $("thread-toggle-run").textContent = active ? "Pause" : ex ? "Reprendre" : "Lancer l’échange";
    $("thread-toggle-run").disabled = !enabled();
    const pending = ex?.queue.length || 0;
    const held = heldCount(group);
    $("thread-held").hidden = !held;
    $("thread-held").textContent = t("Relais retenus") + " (" + held + ")";
    $("thread-run-state").textContent = ex?.paused === "limit" ? "Limite de tours atteinte" :
      ex?.paused === "interrupted" ? "Envoi interrompu" :
      active ? pending ? pending + " en attente" : ex.inFlight ? "En cours" : "À l’écoute" : "En pause";
    for (const tab of $("thread-views").querySelectorAll("[data-thread-view]")) {
      const tabView = tab.dataset.threadView;
      tab.setAttribute("aria-pressed", String(view === tabView));
      if (tabView === "members") tab.textContent = "Fils (" + group.members.length + ")";
      if (tabView === "decisions") {
        const pending = pendingCounts(group).total;
        tab.textContent = t("Décisions") + (pending ? " (" + pending + ")" : "");
      }
      if (tabView === "archive") tab.hidden = !group.notes.length;
    }
    if (view === "members") renderMembers(group);
    else if (view === "decisions") renderDecisions(group);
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
        exchange.wake();
      }
    });
  }

  $("thread-held").onclick = () => {
    view = "journal";
    render();
    $("thread-messages").querySelector(".relay-held")?.focus();
  };
  $("thread-limit-form").onsubmit = event => {
    event.preventDefault();
    const input = $("thread-limit");
    const value = input.valueAsNumber;
    if (!input.checkValidity() || input.dataset.group !== selected) return;
    edit(() => mutate(key(), selected, group => { group.relayHourlyLimit = value; }));
  };
  $("thread-toggle-run").onclick = () => edit(async () => {
    const id = selected;
    await mutate(key(), id, (group) => {
      if (!group || !canExchange(group)) return;
      const existed = !!group.exchange;
      initializeExchange(group);
      const ex = group.exchange;
      if (existed && !ex.paused) ex.paused = "user";
      else delete ex.paused;
    });
    exchange.wake();
  });
  $("thread-coordinator").onchange = (event) => {
    const id = selected;
    const lead = event.target.value;
    edit(() => mutate(key(), id, (group) => setCoordinator(group, lead)));
  };
  $("thread-auto-task").onchange = async (event) => {
    const id = selected;
    const checked = event.target.checked;
    await edit(() => mutate(key(), id, (group) => setAutomaticTasks(group, checked)));
    render();
  };
  $("thread-clear-decisions").onclick = () => {
    const id = selected;
    if (confirmingClear !== id) {
      confirmingClear = id;
      render();
      return;
    }
    confirmingClear = undefined;
    edit(() => mutate(key(), id, clearDecisions));
  };

  $("thread-views").onclick = (event) => {
    const next = event.target.closest("[data-thread-view]")?.dataset.threadView;
    if (!next) return;
    confirmingClear = undefined;
    view = next;
    limit = pageSize;
    $("thread-messages").replaceChildren();
    feedback();
    render();
  };
  $("thread-group").onchange = (event) => {
    confirmingClear = undefined;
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
      const mission = creationMission.value.trim().slice(0, missionLimit);
      await mutate(key(), selected, (_, groups) => groups.push({ id: selected, name: title, mission, members: [], notes: [] }));
      creating = false;
      view = "members";
      input.value = "";
      creationMission.value = "";
    });
  };
  missionInput.oninput = updateMissionButton;
  $("thread-mission-form").onsubmit = (event) => {
    event.preventDefault();
    const id = selected;
    const value = missionInput.value.trim();
    if (value === savedMission) return;
    edit(() => mutate(key(), id, (group) => setMission(group, value)));
  };
  $("thread-link-current").onclick = () => link(current());
  $("thread-existing").onchange = (event) => { $("thread-add-existing").disabled = !enabled() || !event.target.value; };
  $("thread-existing-form").onsubmit = (event) => {
    event.preventDefault();
    link(available().find((member) => memberKey(member) === $("thread-existing").value));
  };
  window.addEventListener("storage", (event) => {
    if (event.key === key() + ":revision") wake();
  });
  setInterval(() => { if (enabled()) wake(); }, 10_000);
  document.addEventListener("vslight:languagechange", () => { refreshRelayBadge(); render(); });
  const confirmHistory = (member, page, observedScope) =>
    exchange.confirmHistory(member, page, "vslight.linkedThreads:" + observedScope);
  const history = deferredCodexHistory({ scope, enabled, confirm: confirmHistory, report });
  document.addEventListener(codexHistoryEvent, ({ detail }) => history.receive(detail));
  return {
    render,
    show,
    workers,
    numbers(agent) {
      const numbers = new Map();
      try {
        const groups = read();
        const active = groups.find((group) => group.id === selected);
        for (const group of active ? [active, ...groups.filter((item) => item !== active)] : groups) {
          group.members.forEach((member, index) => {
            if (member.agent === agent && !numbers.has(member.id)) {
              numbers.set(member.id, "#" + (/^FIL-(\d+)$/.exec(member.alias)?.[1] || (index + 1)));
            }
          });
        }
      } catch { /* Invalid storage is reported by the group panel. */ }
      return numbers;
    },
    async resumeMember(member) {
      const storage = key();
      const id = memberKey(member);
      await mutate(storage, undefined, (_, groups) => {
        for (const group of groups) {
          for (const item of group.members) if (memberKey(item) === id) delete item.paused;
          for (const job of group.exchange?.queue || []) if (job.to === id) {
            delete job.awaitAction;
            delete job.retryAt;
          }
        }
      });
      wake();
    },
    isPaused(member) {
      try { return read().some((group) => group.members.some((item) => item.paused && memberKey(item) === memberKey(member))); }
      catch { return false; }
    },
    async userPrompt(member, text) {
      if (!member.id || !enabled() || !text.trim()) return text;
      const storage = key();
      try {
        await refresh(storage);
        if (key() === storage && enabled()) return coordinatorUserPrompt(read(storage), member, text, label);
      } catch (error) {
        report(error);
      }
      return text;
    },
    wake() { refreshRelayBadge(); history.flush(); wake(); reviewer.tick(); },
    receive: exchange.receive,
    confirmHistory,
  };
}
