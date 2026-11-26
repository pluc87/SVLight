import { $, element, button, status, report } from "./dom.js";
import { fileReference, formatAgentReply } from "./agent-links.js";
import { cachedSessions, rememberSessions } from "./session-cache.js";
import { createSessionStrip, setAgentToggle, setHistoryVisible } from "./session-strip.js";

export function codexPanel({ api, workspace, isActive, models, openReference, refreshGit, renderAgents, sessionScope, showDiff, withMentions, reviews }) {
  let pendingEditorContext = "";
  let preferredThread;
  let reviewTicket;
  const busy = () => openingSession || runningTurn || sendingPrompt || $("toggle-codex").disabled;
  let codexEnabled = false;
  let codexGeneration = 0;
  let runningTurn = false;
  let compacting = false;
  let openingSession = false;
  let currentThread;
  let sendingPrompt = false;
  let codexRelay;
  let codexReadOnly = false;
  let codexHistoryTimer;
  let latestCodexHistory = [];
  let latestCodexSnapshot;
  const codexFollowingLabel = "Suivi du fil";
  const codexSessions = createSessionStrip({
    tabs: $("codex-sessions"),
    prompt: $("prompt"),
    select(id, title) {
      if (id === currentThread) showCodexHistory(false);
      else openSession(id, false, title).catch(report);
    },
  });

  function showCodexHistory(visible) {
    setHistoryVisible($("codex-history"), $("codex-history-button"), $("conversation"),
      $("prompt-form"), visible, codexEnabled);
    if (!visible) sessionsRevision++;
  }
  let threadModel;
  let catalog = [];
  let turnsCursor;
  let sessionsCursor;
  let sessionsRevision = 0;
  const codexItems = new Map();
  const approvals = new Map();
  let scrollFrame;

  function scrollConversation() {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      const log = $("conversation");
      log.scrollTop = log.scrollHeight;
      scrollFrame = undefined;
    });
  }

  function message(text, kind = "") {
    $("codex-empty").hidden = true;
    const node = formattedMessage(text, kind);
    const log = $("conversation");
    log.append(node);
    const isActivity = kind === "activity";
    const messages = log.querySelectorAll(isActivity ? ".message.activity" : ".message:not(.activity)");
    if (messages.length > (isActivity ? 60 : 250)) messages[0].remove();
    if (!isActivity || $("codex-activity").checked) scrollConversation();
    return node;
  }

  function formattedMessage(text, kind) {
    const node = element("div", "", "message " + (kind === "activity" ? "tool activity" : kind));
    if (kind === "assistant") formatAgentReply(node, text, workspace().root, openReference);
    else node.textContent = text;
    return node;
  }

  function codexState(running, text = running ? "En cours…" : codexReadOnly ? codexFollowingLabel : "Prêt") {
    runningTurn = running;
    const busy = running || openingSession || sendingPrompt;
    $("send").disabled = busy;
    $("interrupt").hidden = !running;
    $("codex-state").textContent = text;
    if (codexReadOnly) {
      $("codex-state").title = "Historique actualisé. Envoyer reprend le fil dès que l’autre client libère l’écriture.";
    }
    for (const id of ["codex-history-button", "new-codex", "codex-model", "codex-effort", "codex-speed", "codex-reviewer"]) {
      $(id).disabled = busy;
    }
    $("codex-effort-slider").disabled = busy || $("codex-effort").options.length <= 1;
    $("compact-codex").disabled = busy || !currentThread || codexReadOnly;
    codexSessions.setBusy(busy);
  }

  function setCodex(enabled) {
    codexEnabled = enabled;
    setAgentToggle($("toggle-codex"), "Codex", enabled);
    for (const id of ["new-codex", "codex-history-button", "codex-sessions"]) {
      $(id).hidden = !enabled;
    }
    showCodexHistory(false);
    if (!enabled) {
      finishReview(currentThread);
      codexRelay?.reject(Error("Codex a été arrêté."));
      codexGeneration++;
      openingSession = compacting = sendingPrompt = false;
      currentThread = null;
      setCodexReadOnly(false);
      codexSessions.suspend();
      codexState(false);
      codexItems.clear();
      for (const actions of approvals.values()) actions.textContent = "Demande terminée";
      approvals.clear();
      $("codex-options").open = false;
    } else {
      codexState(false);
    }
    renderAgents();
  }

  function options(select, values, current = select.value) {
    select.replaceChildren(...values.map(([value, label]) => new Option(label, value)));
    if (values.some(([value]) => current === value)) select.value = current;
  }

  const effortLabels = { none: "Aucune", minimal: "Minimale", low: "Faible", medium: "Moyenne", high: "Élevée", xhigh: "Très élevée", max: "Maximale" };

  function renderModelOptions(reset = false) {
    const inherited = catalog.find((item) => item.model === threadModel) || catalog.find((item) => item.isDefault);
    const selector = $("codex-model");
    if (inherited && selector.options.length) {
      selector.options[0].text = (inherited.displayName || inherited.model) + (threadModel ? " · fil" : " · profil");
    }
    const model = catalog.find((item) => item.model === selector.value) || inherited;
    const effort = (model?.supportedReasoningEfforts || []).map(({ reasoningEffort: id }) => [
      id, (effortLabels[id] || id) + (id === model.defaultReasoningEffort ? " · défaut" : ""),
    ]);
    const tiers = (model?.serviceTiers || []).map(({ id, name }) => [
      id, /^(fast|priority)$/i.test(id) ? "Boost · " + (name || id) : name || id,
    ]);
    if (!tiers.length) {
      for (const id of model?.additionalSpeedTiers || []) tiers.push([id, id === "fast" ? "Boost" : id]);
    }
    options($("codex-effort"), [["", "Du fil"], ...effort], reset ? "" : undefined);
    options($("codex-speed"), [["default", "Standard"], ...tiers.filter(([id]) => id !== "default")], reset ? "default" : undefined);
    renderCodexSettingsLabel();
  }

  function renderCodexSettingsLabel() {
    const model = $("codex-model").selectedOptions[0]?.text.split(" · ")[0];
    const effort = $("codex-effort");
    const slider = $("codex-effort-slider");
    slider.max = Math.max(0, effort.options.length - 1);
    slider.value = Math.max(0, effort.selectedIndex);
    slider.disabled = runningTurn || openingSession || effort.options.length <= 1;
    const value = effort.selectedOptions[0]?.text || "Du fil";
    slider.setAttribute("aria-valuetext", value);
    $("codex-effort-value").textContent = value;
    const speed = $("codex-speed").value !== "default" ? $("codex-speed").selectedOptions[0]?.text?.split(" · ")[0] : "";
    $("codex-options-summary").textContent = [model, effort.value ? value.split(" · ")[0] : "", speed].filter(Boolean).join(" · ") || "Réglages";
  }

  async function loadCatalog(generation) {
    const list = await api("codex/models");
    if (generation !== codexGeneration) return;
    catalog = list;
    models("codex", catalog);
    options($("codex-model"), [["", "Du fil / profil"], ...catalog.map(({ model, displayName }) => [model, displayName || model])]);
    renderModelOptions();
  }

  function resetConversation() {
    $("conversation").replaceChildren($("older-messages"), $("codex-empty"));
    $("older-messages").hidden = true;
    $("codex-empty").hidden = false;
    codexItems.clear();
    approvals.clear();
    turnsCursor = null;
    latestCodexHistory = [];
    latestCodexSnapshot = undefined;
  }

  function setCodexReadOnly(readOnly) {
    if (!readOnly && codexReadOnly) $("codex-state").removeAttribute("title");
    codexReadOnly = readOnly;
    clearTimeout(codexHistoryTimer);
    if (!readOnly) {
      latestCodexHistory = [];
      latestCodexSnapshot = undefined;
      return;
    }
    const refresh = async () => {
      const thread = currentThread;
      if (isActive() && !document.hidden && !$("codex").hidden && !$("conversation").hidden &&
          $("linked-threads").hidden && $("subagent-panel").hidden &&
          !openingSession && !sendingPrompt && !$("layout").classList.contains("agents-collapsed")) {
        try { await loadMessages(undefined, true); } catch { /* Retry on the next refresh. */ }
      }
      if (codexReadOnly && currentThread === thread && codexHistoryTimer === timer) {
        schedule();
      }
    };
    let timer;
    const schedule = () => { codexHistoryTimer = timer = setTimeout(refresh, 2500); };
    schedule();
  }

  async function loadMessages(cursor, refresh = false) {
    const generation = codexGeneration;
    const thread = currentThread;
    const log = $("conversation");
    const page = await api("codex/history", { cursor });
    if (generation !== codexGeneration || thread !== currentThread || page.id !== thread) return;
    if (refresh && (!codexReadOnly || openingSession || sendingPrompt)) return;
    const snapshot = !cursor && codexReadOnly && JSON.stringify(page.messages);
    if (refresh && snapshot === latestCodexSnapshot) return;
    const nodes = page.messages.map(({ text, role }) => formattedMessage(text, role));
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    if (refresh) {
      const ids = new Set(page.messages.map(({ id }) => id).filter(Boolean));
      const overlap = latestCodexHistory.findIndex(({ id }) => ids.has(id));
      if (overlap !== -1) {
        for (const { node } of latestCodexHistory.splice(overlap)) node.remove();
      }
      log.append(...nodes);
    } else {
      $("older-messages").after(...nodes);
      turnsCursor = page.nextCursor;
      $("older-messages").hidden = !turnsCursor;
    }
    if (!cursor && codexReadOnly) {
      latestCodexSnapshot = snapshot;
      latestCodexHistory.push(...nodes.map((node, index) => ({ node, id: page.messages[index].id })));
      for (const { node } of latestCodexHistory.splice(0, Math.max(0, latestCodexHistory.length - 250))) node.remove();
    }
    if (nodes.length || log.querySelector(".message")) $("codex-empty").hidden = true;
    if (!cursor && (!refresh || atEnd)) scrollConversation();
  }

  async function openSession(id, archived = false, title) {
    if (!codexEnabled || openingSession || runningTurn || sendingPrompt) return;
    if (id === currentThread && !archived) {
      showCodexHistory(false);
      return;
    }
    openingSession = true;
    const generation = codexGeneration;
    codexState(false, "Ouverture du fil…");
    try {
      const session = await api("codex/open", { id, archived });
      if (generation !== codexGeneration) return;
      currentThread = session.id;
      setCodexReadOnly(session.readOnly === true);
      threadModel = session.model;
      $("codex-model").value = "";
      renderModelOptions(true);
      resetConversation();
      codexSessions.activate(session.id, title || session.title);
      showCodexHistory(false);
      await loadMessages();
    } finally {
      if (generation === codexGeneration) {
        openingSession = false;
        codexState(false);
      }
    }
  }

  async function loadSessions(append = false) {
    const revision = ++sessionsRevision;
    const list = $("history-results");
    const archived = $("history-archived").checked;
    const search = $("history-search").value.trim();
    const scope = sessionScope();
    const canCache = !archived && !search;
    $("history-more").hidden = true;
    function show(entries) {
      for (const session of entries) {
        const row = button("", async () => {
          if (openingSession) return;
          row.disabled = true;
          try {
            await openSession(session.id, archived, session.name || session.preview);
          } catch (error) {
            row.disabled = false;
            report(error);
            if (!$("codex-history").hidden) list.prepend(element("p", error.message, "group-label"));
          }
        }, "history-row");
        row.append(element("strong", session.name || session.preview || "Session sans titre"));
        if (session.name && session.preview && session.name !== session.preview) {
          row.append(element("small", session.preview.length > 160 ? session.preview.slice(0, 160) + "…" : session.preview));
        }
        const date = session.updatedAt ? new Date(session.updatedAt * 1000).toLocaleString("fr-FR") : "";
        row.append(element("small", [date, session.model, archived ? "Restaurer et reprendre" : ""].filter(Boolean).join(" · ")));
        list.append(row);
      }
    }
    if (!append) {
      list.replaceChildren();
      const cached = canCache ? cachedSessions(scope, "codex") : [];
      if (cached.length) show(cached.map(({ id, title, updatedAt }) => ({ id, name: title, updatedAt })));
      else list.append(element("p", "Chargement…", "group-label"));
    }
    try {
      const page = await api("codex/sessions", { archived, search: search || null, cursor: append ? sessionsCursor : null });
      if (revision !== sessionsRevision) return;
      if (!append) list.replaceChildren();
      sessionsCursor = page.nextCursor;
      $("history-more").hidden = !sessionsCursor;
      if (canCache) rememberSessions(scope, "codex", page.data.map(({ id, name, preview, updatedAt }) =>
        ({ id, title: name || preview, updatedAt })), append);
      show(page.data);
      if (!list.children.length) list.append(element("p", "Aucune session trouvée.", "group-label"));
    } catch (error) {
      if (revision === sessionsRevision) {
        list.replaceChildren(element("p", error.message, "group-label"));
      }
    }
  }

  function showApproval({ id, params }) {
    const command = Array.isArray(params.command) ? params.command.join(" ") : params.command;
    const network = params.networkApprovalContext;
    const context = network ? `Accès réseau · ${network.host}`
      : command || params.reason || "Modification de fichiers";
    const node = message(context, "tool");
    const actions = element("div", "", "approval-actions");
    const choices = [
      ["Une fois", "accept", "Autorisé une fois"],
      ["Pour le fil", "acceptForSession", "Autorisé pour la session Codex"],
      ["Refuser", "decline", "Refusé"],
      ["Interrompre", "cancel", "Interrompu"],
    ];
    for (const [label, decision, result] of choices) {
      if (!params.vslightDecisions?.includes(decision)) continue;
      actions.append(button(label, async () => {
        try {
          await api("codex/approve", { id, decision });
          actions.textContent = result;
          approvals.delete(id);
        } catch (error) {
          report(error);
        }
      }, decision === "accept" ? "primary" : ""));
    }
    approvals.set(id, actions);
    node.append(actions);
  }

  function receiveCodex(incoming) {
    const { method, params } = incoming;
    if (codexRelay && codexRelay.id === params?.threadId) codexRelay.update(method, params);
    if (method === "turn/started") codexState(true, compacting ? "Compaction…" : undefined);
    if (method === "error") {
      if (params.willRetry) {
        codexState(true, "Reconnexion…");
        $("codex-state").title = params.error.additionalDetails || params.error.message;
      } else {
        message(params.error.message, "error");
      }
    }
    if (method === "turn/completed") {
      finishReview(params.threadId || currentThread);
      compacting = false;
      $("codex-state").removeAttribute("title");
      const state = { interrupted: "Arrêté", failed: "Échec" }[params.turn.status];
      codexState(false, state);
      if (params.turn.error) message(params.turn.error.message, "error");
      refreshGit().catch(report);
    }
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") showApproval(incoming);
    if (method === "item/autoApprovalReview/started") $("codex-state").textContent = "Smart Allow…";
    if (method === "item/autoApprovalReview/completed") {
      const { status, rationale } = params.review;
      const label = { approved: "Autorisé", denied: "Refusé", timedOut: "Délai dépassé", aborted: "Annulé" }[status];
      if (label) message(["Smart Allow · " + label, rationale].filter(Boolean).join("\n"),
        status === "approved" ? "tool activity" : "tool");
      $("codex-state").textContent = "En cours…";
    }
    if (method === "serverRequest/resolved") {
      const actions = approvals.get(params.requestId);
      if (actions) actions.textContent = "Demande terminée";
      approvals.delete(params.requestId);
    }
    if (method === "item/agentMessage/delta") {
      if (!codexItems.has(params.itemId)) codexItems.set(params.itemId, message(""));
      const node = codexItems.get(params.itemId);
      if (node.firstChild) node.firstChild.appendData(params.delta);
      else node.append(params.delta);
      scrollConversation();
    }
    if (method === "item/completed") {
      const { item } = params;
      if (item.type === "agentMessage") {
        const node = codexItems.get(item.id);
        if (node) {
          node.replaceChildren();
          formatAgentReply(node, item.text, workspace().root, openReference).then(scrollConversation);
        } else message(item.text, "assistant");
        codexItems.delete(item.id);
      } else if (item.type === "commandExecution") {
        message([item.command, item.aggregatedOutput].filter(Boolean).join("\n"), "activity");
      } else if (item.type === "fileChange") {
        const node = message("", "activity");
        for (const { path } of item.changes) {
          const reference = fileReference(path, workspace().root);
          if (reference) node.append(button(path, () => openReference(reference), "path-link"));
          else node.append(path);
          node.append("\n");
        }
      } else if (item.type === "contextCompaction") {
        message("Contexte compacté", "tool");
      } else if (item.type === "reasoning") {
        message(item.summary, "activity");
      }
    }
    if (method === "turn/diff/updated" && params.diff) {
      const id = "codex:diff";
      const node = message("", "tool");
      node.append(button("Voir le diff de Codex", () => {
        showDiff(id, params.diff);
      }));
    }
  }

  function finishReview(thread) {
    const ticket = reviewTicket;
    reviewTicket = undefined;
    if (ticket) reviews.finish(ticket, thread);
  }

  async function codexPrompt(text, expectedSessionId) {
    const generation = codexGeneration;
    const ticket = await reviews.start("codex");
    if (generation !== codexGeneration) {
      reviews.finish(ticket);
      throw Error("Codex a été arrêté.");
    }
    reviewTicket = ticket;
    try {
      return await api("codex/prompt", {
        text, expectedSessionId, model: $("codex-model").value || null,
        effort: $("codex-effort").value || null, speed: $("codex-speed").value || null,
        reviewer: $("codex-reviewer").value,
      });
    } catch (error) {
      if (reviewTicket === ticket) finishReview(currentThread);
      throw error;
    }
  }

  $("prompt-form").onsubmit = async (event) => {
    event.preventDefault();
    const text = $("prompt").value.trim();
    if (!text || runningTurn || openingSession || sendingPrompt) return;
    const generation = codexGeneration;
    sendingPrompt = true;
    $("prompt").value = "";
    $("codex-options").open = false;
    const sent = message(text, "user");
    codexState(true, "Connexion…");
    try {
      const model = $("codex-model").value || null;
      const input = await withMentions(text);
      if (generation !== codexGeneration) return;
      const session = await codexPrompt(input);
      if (generation === codexGeneration) {
        currentThread = session.id;
        setCodexReadOnly(false);
        codexSessions.activate(session.id);
        codexSessions.name(session.id, text);
        if (model) threadModel = model;
        const state = $("codex-state").textContent;
        if (!runningTurn) codexState(false, state === codexFollowingLabel ? undefined : state);
      }
    } catch (error) {
      if (generation !== codexGeneration) return;
      if (codexReadOnly) report(error);
      else message(error.message, "error");
      sent.remove();
      codexState(false);
      $("prompt").value = text;
    } finally {
      if (generation === codexGeneration) {
        sendingPrompt = false;
        codexState(runningTurn, $("codex-state").textContent);
      }
    }
  };

  $("prompt").onkeydown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $("prompt-form").requestSubmit();
    }
  };

  $("toggle-codex").onclick = async () => {
    const enable = !codexEnabled;
    $("toggle-codex").disabled = true;
    try {
      const result = await api(enable ? "codex/start" : "codex/stop", {});
      setCodex(enable);
      if (enable) {
        const generation = codexGeneration;
        const catalogRequest = loadCatalog(generation).catch(report);
        const saved = preferredThread || result.saved;
        preferredThread = undefined;
        if (saved) await openSession(saved).catch(report);
        if (generation === codexGeneration && !currentThread) {
          resetConversation();
          codexSessions.activate(null);
        }
        if (pendingEditorContext) {
          addContext(pendingEditorContext);
          pendingEditorContext = "";
        }
        $("prompt").focus();
        await catalogRequest;
      }
    } catch (error) {
      report(error);
    } finally {
      $("toggle-codex").disabled = false;
    }
  };
  $("new-codex").onclick = async () => {
    const generation = codexGeneration;
    openingSession = true;
    codexState(false, "Nouveau fil…");
    try {
      await api("codex/new", {});
      if (generation !== codexGeneration) return;
      currentThread = threadModel = null;
      setCodexReadOnly(false);
      codexSessions.activate(null);
      showCodexHistory(false);
      resetConversation();
      renderModelOptions(true);
      $("prompt").focus();
    } catch (error) {
      report(error);
    } finally {
      if (generation === codexGeneration) {
        openingSession = false;
        codexState(false);
      }
    }
  };
  $("codex-model").onchange = () => renderModelOptions(true);
  $("codex-speed").onchange = renderCodexSettingsLabel;
  $("codex-effort-slider").oninput = () => {
    $("codex-effort").selectedIndex = Number($("codex-effort-slider").value);
    renderCodexSettingsLabel();
  };
  $("codex-activity").onchange = () => {
    $("conversation").classList.toggle("show-activity", $("codex-activity").checked);
  };
  $("compact-codex").onclick = async () => {
    if (openingSession || runningTurn || !currentThread) return;
    compacting = true;
    const generation = codexGeneration;
    codexState(true, "Compaction…");
    try {
      await api("codex/compact", {});
    } catch (error) {
      if (generation !== codexGeneration) return;
      compacting = false;
      codexState(false);
      message(error.message, "error");
    }
  };
  $("codex-history-button").onclick = () => {
    const visible = $("codex-history").hidden;
    showCodexHistory(visible);
    if (visible) loadSessions();
  };
  $("history-search-form").onsubmit = (event) => { event.preventDefault(); loadSessions(); };
  $("history-archived").onchange = () => loadSessions();
  $("history-more").onclick = () => loadSessions(true);
  $("older-messages").onclick = async () => {
    const older = $("older-messages");
    older.disabled = true;
    try { if (turnsCursor) await loadMessages(turnsCursor); } catch (error) { report(error); }
    finally { older.disabled = false; }
  };
  $("interrupt").onclick = () => api("codex/interrupt", {}).catch(report);

  async function deliver(member, text, canStart, stillActive) {
    if (!codexEnabled && canStart) {
      $("toggle-codex").disabled = true;
      try {
        await api("codex/start", {});
        setCodex(true);
        loadCatalog(codexGeneration).catch(report);
      } finally { $("toggle-codex").disabled = false; }
    }
    if (!codexEnabled || busy()) throw Error("Codex est arrêté ou occupé.");
    if (currentThread !== member.id) await openSession(member.id, false, member.title);
    if (!stillActive() || currentThread !== member.id) throw Error("Le fil n’est plus disponible.");

    const generation = codexGeneration;
    sendingPrompt = true;
    const sent = message(text, "user");
    codexState(true, "Connexion…");
    const parts = new Map();
    let size = 0;
    const reply = new Promise((resolve, reject) => {
      codexRelay = {
        id: member.id, reject,
        update(method, params) {
          const item = params.item;
          if (method === "item/agentMessage/delta" || (method === "item/completed" && item?.type === "agentMessage")) {
            const id = item?.id ?? params.itemId;
            const previous = parts.get(id) || "";
            const text = item ? item.text || "" : previous + params.delta;
            const next = text.slice(-16_000);
            size += next.length - previous.length;
            parts.set(id, next);
            if (size > 32_000 || parts.size > 20) {
              const first = parts.keys().next().value;
              size -= parts.get(first).length;
              parts.delete(first);
            }
          }
          if (method === "turn/completed") {
            if (params.turn.status === "completed") resolve([...parts.values()].join("\n\n"));
            else reject(Error(params.turn.error?.message || "Le tour Codex a été interrompu ou a échoué."));
          }
        },
      };
    });
    let accepted = false;
    try {
      const request = codexPrompt(text, member.id).then((result) => {
        accepted = true;
        if (generation === codexGeneration) setCodexReadOnly(false);
        return result;
      });
      const [, response] = await Promise.all([request, reply]);
      return response;
    } finally {
      codexRelay = undefined;
      if (generation === codexGeneration) {
        if (!accepted) sent.remove();
        sendingPrompt = false;
        codexState(false);
      }
    }
  }
  function addContext(text) {
    if (!codexEnabled) {
      pendingEditorContext = [pendingEditorContext, text].filter(Boolean).join("\n\n");
      status("Contexte prêt. Démarre Codex avec ▶ pour retrouver le brouillon.");
      return;
    }
    showCodexHistory(false);
    const input = $("prompt");
    input.value = [input.value, text].filter(Boolean).join("\n\n");
    input.focus();
  }
  return { get enabled() { return codexEnabled; }, get current() { return currentThread; }, get sessions() { return codexSessions; }, busy, setCodex, openSession, receive: receiveCodex, message, addContext, deliver,
    prefer(id) { preferredThread = id; },
  };
}
