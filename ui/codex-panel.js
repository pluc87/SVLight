import { basename, element, button, status, report } from "./dom.js";
import { fileReference } from "./agent-links.js";
import { cachedSessions, rememberSessions } from "./session-cache.js";
import { createSessionStrip, setAgentToggle, setHistoryVisible } from "./session-strip.js";
import { approvalCard } from "./approval-card.js";
import { codexRecovery } from "./codex-recovery.js";
import { requireEffort } from "./worker-settings.js";
import { rememberThreadPermission, threadPermission } from "./thread-permissions.js";
import { agentConnection } from "./agent-connection.js";
import { agentClipboard } from "./agent-clipboard.js";
import { composerIndicators } from "./agent-composer.js";
import { agentImages, sentImage } from "./agent-images.js";
import { formatRelayReply, relayMessage } from "./agent-relay.js";
import { assistantReplies } from "./agent-replies.js";
import { conversationScroll } from "./conversation-scroll.js";
import { messageTime } from "./message-time.js";
import { t } from "./i18n.js";
import { codexPromptReceipt, publishCodexHistory } from "./thread-receipts.js";

const missingHistoryThread = (error) => /^thread not found(?:\s*:[^\r\n]+|\.)?$/i.test(error?.message?.trim());
const missingHistory = { label: "Fil introuvable.", detail: "Le message reste consultable dans le journal des échanges." };

export function codexPanel({ $, signal, worktree, parallel, api, workspace, isActive, models, openReference, refreshGit, renderAgents, sessionScope, showDiff, withMentions, reviews, turnFinished, linkedReply, linkedUserPrompt, linkedWorkers, previewImage, pasteCommand, draft }) {
  let pendingEditorContext = "";
  let preferredThread;
  let openingThread;
  let resumeRequested = false;
  const recovery = codexRecovery(sessionScope);
  const reviewer = $("codex-reviewer");
  const indicators = composerIndicators($("codex-state"), $("codex-mode"));
  indicators.permission(reviewer);
  if (worktree) {
    const label = $("codex-worktree");
    label.hidden = false;
    label.textContent = basename(worktree.replaceAll("\\", "/"));
    label.title = worktree;
  }
  function restoreReviewer(id) {
    const mode = threadPermission(sessionScope(), "codex", id, "reviewer");
    reviewer.value = [...reviewer.options].some((option) => option.value === mode) ? mode : "user";
    indicators.refresh();
    indicators.emphasize(reviewer.value === "auto_review");
  }
  function saveReviewer(id, mode) {
    try { rememberThreadPermission(sessionScope(), "codex", id, "reviewer", mode); }
    catch (error) { report(error); }
  }
  reviewer.onchange = () => {
    saveReviewer(currentThread, reviewer.value);
    indicators.emphasize(reviewer.value === "auto_review");
  };
  let reviewTicket;
  const busy = () => openingSession || runningTurn || sendingPrompt || $("toggle-codex").disabled;
  let codexEnabled = false;
  let starting;
  let preparing;
  let codexGeneration = 0;
  let runningTurn = false;
  let compacting = false;
  let openingSession = false;
  let currentThread;
  let sendingPrompt = false;
  let activeTurnId;
  let steering = false;
  let reconnecting = false;
  let resumeFailed = false;
  let pendingPrompt;
  let pendingSteer;
  let detachedDraft = "";
  let codexRelay;
  const replies = assistantReplies();
  let codexReadOnly = false;
  let codexHistoryTimer;
  let latestCodexHistory = [];
  const codexFollowingLabel = "Lecture seule";
  const lockExplanation = "Une autre fenêtre ou un autre client écrit dans ce fil. Tu peux suivre les messages ici. Ferme le fil ailleurs, puis envoie ton message ici.";
  function showLock() {
    const notice = $("codex-lock-notice");
    notice.hidden = !codexReadOnly;
    notice.textContent = codexReadOnly ? t(lockExplanation) : "";
    if (codexReadOnly) $("codex-state").title = notice.textContent;
  }
  document.addEventListener("vslight:languagechange", showLock, { signal });
  const codexSessions = createSessionStrip({
    tabs: $("codex-sessions"),
    prompt: $("prompt"),
    durableDraft: draft,
    select(id, title) {
      if (id === currentThread) showCodexHistory(false);
      else if (currentThread || busy()) parallel(id, { title }).catch(report);
      else openSession(id, false, title).catch(report);
    },
  });

  agentClipboard({ api, log: $("conversation"), prompt: $("prompt"),
    name: "Codex", scope: () => codexSessions.current, fullTranscript, signal, pasteCommand });
  const images = agentImages({ prompt: $("prompt"), scope: () => codexSessions.current,
    available: () => codexEnabled && !runningTurn && !sendingPrompt && !openingSession && !resumeFailed, previewImage, signal, draft });
  const connection = agentConnection({
    signal,
    start: (id) => api("codex/start", { connection: id }),
    toggle: $("toggle-codex"),
    recover() {
      resumeRequested = true;
      $("toggle-codex").click();
    },
    disconnected() {
      const interrupted = runningTurn || sendingPrompt;
      preferredThread = openingThread || currentThread || preferredThread;
      recovery.remember(preferredThread);
      const input = $("prompt");
      input.value = [pendingPrompt, pendingSteer, input.value].filter(Boolean).join("\n\n");
      if (!currentThread && !preferredThread && input.value) {
        detachedDraft = input.value;
        input.value = "";
      }
      setCodex(false);
      return interrupted;
    },
  });

  function restoreDraft() {
    if (!detachedDraft) return;
    const input = $("prompt");
    input.value = [detachedDraft, input.value].filter(Boolean).join("\n\n");
    detachedDraft = "";
  }

  function showCodexHistory(visible) {
    setHistoryVisible($("codex-history"), $("codex-history-button"), $("conversation"),
      $("prompt-form"), visible, codexEnabled);
    if (!visible) sessionsRevision++;
  }
  let threadModel;
  let catalog = [];
  let catalogReady;
  let turnsCursor;
  let historyNotice;
  let historyState;
  let historyErrorText;
  let sessionsCursor;
  let sessionsRevision = 0;
  const codexItems = new Map();
  const approvals = new Map();
  const scrolling = conversationScroll($("conversation"), signal);
  const scrollConversation = scrolling.update;
  const threadDiffs = new Map();
  function showDiffButton(thread = currentThread) {
    const count = threadDiffs.get(thread)?.size || 0;
    const control = $("codex-diff-button");
    control.hidden = !showDiff || !count || !codexEnabled;
    control.textContent = count ? "Diff " + count : "Diff";
    control.onclick = () => showDiff?.(thread, [...(threadDiffs.get(thread)?.values() || [])]);
  }

  function message(text, kind = "", source) {
    $("codex-empty").hidden = true;
    const node = formattedMessage(text, kind, source, Date.now());
    const log = $("conversation");
    log.append(node);
    const isActivity = kind === "activity";
    const messages = log.querySelectorAll(isActivity ? ".message.activity" : ".message:not(.activity)");
    if (messages.length > (isActivity ? 60 : 250)) messages[0].remove();
    if (!isActivity || $("codex-activity").checked) scrollConversation();
    return node;
  }

  function formattedMessage(text, kind, source, timestamp, image) {
    const excerpt = typeof text === "string" ? text.slice(0, 64_000) : "";
    if (kind === "user") {
      const relay = relayMessage(excerpt, source);
      if (relay) {
        messageTime(relay, timestamp);
        return relay;
      }
    }
    const node = element("div", "", "message " + (kind === "activity" ? "tool activity" : kind));
    node.tabIndex = 0;
    if (kind === "user" || kind === "assistant") messageTime(node, timestamp);
    if (kind === "assistant") {
      const id = currentThread;
      formatRelayReply(node, excerpt, workspace().root, openReference, id && linkedReply && ((text) => linkedReply(id, text)));
    }
    else node.textContent = excerpt;
    if (kind === "user" && image) sentImage(node, image, previewImage);
    return node;
  }

  function codexState(running, text = running ? "En cours…" : codexReadOnly ? codexFollowingLabel : "Prêt") {
    runningTurn = running;
    images.update();
    const busy = running || openingSession || sendingPrompt;
    indicators.working(busy);
    const canSteer = running && activeTurnId && !compacting && !codexRelay && !reconnecting;
    $("send").disabled = resumeFailed || busy && !canSteer || steering;
    $("send").textContent = canSteer ? t("Ajouter au tour ↑", "Add to turn ↑") : t("Envoyer ↑", "Send ↑");
    $("interrupt").hidden = !running;
    $("codex-state").textContent = text;
    if (!reconnecting) $("codex-state").removeAttribute("title");
    if (codexReadOnly) {
      $("codex-state").title = t(lockExplanation);
    }
    for (const id of ["codex-model", "codex-effort", "codex-speed", "codex-reviewer"]) {
      $(id).disabled = busy;
    }
    $("new-codex").title = t("Nouveau fil Codex");
    $("codex-effort-slider").disabled = busy || $("codex-effort").options.length <= 1;
    $("compact-codex").disabled = busy || !currentThread || codexReadOnly;
    $("compact-codex").title = currentThread && codexSessions.title ?
      t("Compacter le fil", "Compact thread") + " · " + codexSessions.title :
      t("Compacter le contexte Codex", "Compact Codex context");
    codexSessions.setBusy(busy);
  }

  function setCodex(enabled) {
    codexEnabled = enabled;
    setAgentToggle($("toggle-codex"), "Codex", enabled);
    for (const id of ["new-codex", "codex-history-button", "compact-codex", "codex-sessions"]) {
      $(id).hidden = !enabled;
    }
    showCodexHistory(false);
    showDiffButton(enabled ? currentThread : undefined);
    if (!enabled) {
      finishReview(currentThread);
      codexRelay?.reject(Error("Codex a été arrêté."));
      codexGeneration++;
      connection.clear();
      pendingPrompt = pendingSteer = undefined;
      reconnecting = resumeFailed = false;
      openingSession = compacting = sendingPrompt = false;
      openingThread = undefined;
      replies.clear();
      currentThread = null;
      activeTurnId = undefined;
      steering = false;
      setCodexReadOnly(false);
      codexSessions.suspend();
      codexState(false);
      codexItems.clear();
      clearApprovals();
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
    showHistoryState();
    $("conversation").replaceChildren($("older-messages"), $("codex-empty"));
    scrolling.reset();
    $("older-messages").hidden = true;
    $("codex-empty").hidden = false;
    codexItems.clear();
    clearApprovals();
    turnsCursor = null;
    latestCodexHistory = [];
  }

  function renderHistoryState() {
    historyNotice?.remove();
    historyNotice = undefined;
    if (!historyState) return;
    const { label, detail, retry } = historyState;
    historyNotice = element("div", "", "group-label");
    historyNotice.setAttribute("role", "status");
    historyNotice.append(element("p", t(label) + (detail ? " " + t(detail) : "")));
    if (retry) {
      const action = button(t("Réessayer l’historique"), async () => {
        action.disabled = true;
        try { await retry(); }
        finally { action.disabled = false; }
      }, "outline");
      historyNotice.append(action);
    }
    $("older-messages").before(historyNotice);
  }

  function showHistoryState(state) {
    historyState = state;
    renderHistoryState();
  }
  document.addEventListener("vslight:languagechange", renderHistoryState, { signal });

  function historyError(label, detail) {
    historyErrorText = t(label) + (detail ? " " + t(detail) : "");
    return Error(historyErrorText);
  }

  function setCodexReadOnly(readOnly) {
    if (!readOnly && codexReadOnly) $("codex-state").removeAttribute("title");
    codexReadOnly = readOnly;
    showLock();
    clearTimeout(codexHistoryTimer);
    if (!readOnly) {
      latestCodexHistory = [];
      return;
    }
    const refresh = async () => {
      const thread = currentThread;
      if (isActive() && !document.hidden && !$("codex").hidden && !$("conversation").hidden &&
          !openingSession && !sendingPrompt) {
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

  async function fullTranscript() {
    const thread = currentThread;
    const generation = codexGeneration;
    const pages = [];
    const seen = new Set();
    const encoder = new TextEncoder();
    let bytes = 0;
    let cursor;
    for (let index = 0; index < 100; index++) {
      const page = await api("codex/history", { cursor });
      if (generation !== codexGeneration || thread !== currentThread || page.id !== thread) {
        throw Error(t("Le fil a changé pendant l’export."));
      }
      const content = page.messages.map(({ role, text }) =>
        "## " + (role === "user" ? t("Toi") : "Codex") + "\n\n" + text).join("\n\n");
      bytes += encoder.encode(content).length + 2;
      if (bytes > 2_000_000 || seen.has(page.nextCursor)) break;
      pages.unshift(content);
      cursor = page.nextCursor;
      if (!cursor) return pages.join("\n\n");
      seen.add(cursor);
    }
    return "_ " + t("Historique exporté partiellement.") + " _\n\n" + pages.join("\n\n");
  }

  async function loadMessages(cursor, refresh = false) {
    const generation = codexGeneration;
    const thread = currentThread;
    const observedScope = sessionScope();
    const log = $("conversation");
    const current = () => generation === codexGeneration && thread === currentThread && observedScope === sessionScope();
    let page;
    try {
      page = await api("codex/history", { cursor });
    } catch (error) {
      if (!current()) return;
      if (refresh) throw error;
      if (missingHistoryThread(error)) {
        showHistoryState(missingHistory);
        throw historyError(missingHistory.label, missingHistory.detail);
      }
      const label = "Historique temporairement indisponible.";
      showHistoryState({ label, retry: () => current() && loadMessages(cursor) });
      throw historyError(label);
    }
    if (!current() || page.id !== thread) return;
    if (refresh && (!codexReadOnly || openingSession || sendingPrompt)) return;
    if (!worktree) publishCodexHistory({ agent: "codex", id: thread }, page, observedScope);
    const capacity = cursor ? Math.max(0, 1000 - log.querySelectorAll(".message").length) : 250;
    const messages = capacity ? page.messages.slice(-capacity) : [];
    if (!cursor && codexReadOnly) {
      mergeRecentMessages(log, messages);
      if (!refresh && page.condensed) {
        $("older-messages").after(element("p", t("Aperçu allégé pour ce tour volumineux."), "group-label"));
      }
    } else if (!refresh) {
      const nodes = messages.map(({ text, role, timestamp, image }) => formattedMessage(text, role, undefined, timestamp, image));
      if (page.condensed) {
        nodes.unshift(element("p", t("Aperçu allégé pour ce tour volumineux."), "group-label"));
      }
      $("older-messages").after(...nodes);
    }
    if (!refresh) {
      if (historyErrorText && document.getElementById("status").textContent === historyErrorText) status();
      historyErrorText = undefined;
      turnsCursor = cursor && capacity <= messages.length ? null : page.nextCursor;
      $("older-messages").hidden = !turnsCursor;
      showHistoryState(turnsCursor ? { label: "Historique incomplet.",
        detail: "Charge les messages précédents pour afficher la suite." } : undefined);
    }
    if (log.querySelector(".message")) $("codex-empty").hidden = true;
    if (!cursor) scrollConversation();
  }

  function mergeRecentMessages(log, messages) {
    // A summary page can omit items that were visible on the previous poll.
    const known = new Map(latestCodexHistory.map((entry) => [entry.id, entry]));
    let before = latestCodexHistory.length;
    for (let index = messages.length - 1; index >= 0; index--) {
      const { id, text, role, timestamp, image } = messages[index];
      if (!text?.trim() && !image) continue;
      const key = id ?? JSON.stringify([role, text, image]);
      const entry = known.get(key);
      if (entry) {
        if (!entry.text.startsWith(text)) {
          const node = formattedMessage(text, role, undefined, timestamp, image);
          entry.node.replaceWith(node);
          Object.assign(entry, { node, text });
        }
        before = latestCodexHistory.indexOf(entry);
      } else {
        const node = formattedMessage(text, role, undefined, timestamp, image);
        const added = { id: key, text, node };
        log.insertBefore(node, latestCodexHistory[before]?.node ?? null);
        latestCodexHistory.splice(before, 0, added);
        known.set(key, added);
      }
    }
    const overflow = Math.max(0, latestCodexHistory.length - 250);
    for (const { node } of latestCodexHistory.splice(0, overflow)) node.remove();
  }

  async function openSession(id, archived = false, title) {
    if (!codexEnabled || openingSession || runningTurn || sendingPrompt) return;
    if (id === currentThread && !archived) {
      showCodexHistory(false);
      return;
    }
    openingSession = true;
    openingThread = id;
    const generation = codexGeneration;
    codexState(false, "Ouverture du fil…");
    try {
      const session = await api("codex/open", { id, archived }).catch((error) => {
        if (missingHistoryThread(error)) throw historyError(missingHistory.label, missingHistory.detail);
        throw error;
      });
      if (generation !== codexGeneration) return;
      currentThread = session.id;
      resumeFailed = false;
      showDiffButton();
      setCodexReadOnly(session.readOnly === true);
      threadModel = session.model;
      $("codex-model").value = "";
      renderModelOptions(true);
      resetConversation();
      codexSessions.activate(session.id, title || session.title);
      renderAgents();
      restoreReviewer(session.id);
      preferredThread = undefined;
      connection.ready();
      restoreDraft();
      showCodexHistory(false);
      await loadMessages();
      if (generation === codexGeneration) recovery.clear(session.id);
    } finally {
      if (generation === codexGeneration) {
        openingSession = false;
        openingThread = undefined;
        codexState(false, resumeFailed ? "Choisis un fil ou crée un nouveau fil." : undefined);
      }
    }
  }

  async function loadSessions(append = false) {
    const revision = ++sessionsRevision;
    const list = $("history-results");
    const archived = $("history-archived").checked;
    const search = $("history-search").value.trim();
    const scope = sessionScope();
    const selectedWorktree = $("codex-history-worktree").value || undefined;
    const externalExec = Boolean(selectedWorktree && $("codex-history-exec").checked);
    $("codex-history-exec-label").hidden = !selectedWorktree;
    const canCache = !archived && !search && !selectedWorktree;
    const query = search.toLocaleLowerCase();
    const workers = archived || selectedWorktree ? [] : (linkedWorkers?.() ?? [])
      .filter(({ id, title, context }) => [id, title, context].some((value) => value?.toLocaleLowerCase().includes(query)));
    const workerIds = new Set(workers.map(({ id }) => id));
    $("history-more").hidden = true;
    function show(entries, target = list) {
      for (const session of entries) {
        const row = button("", async () => {
          if (openingSession) return;
          row.disabled = true;
          try {
            const label = session.name || session.preview;
            const title = selectedWorktree ? basename(selectedWorktree.replaceAll("\\", "/")) + (label ? " · " + label : "") : label;
            if (selectedWorktree || (session.id !== currentThread && (currentThread || busy()))) {
              await parallel(session.id, { archived, title, worktree: selectedWorktree || worktree });
              showCodexHistory(false);
            } else await openSession(session.id, archived, title);
          } catch (error) {
            report(error);
            if (!$("codex-history").hidden) list.prepend(element("p", t(error.message), "group-label"));
          } finally { row.disabled = false; }
        }, "history-row");
        row.append(element("strong", session.name || session.preview || "Session sans titre"));
        if (session.name && session.preview && session.name !== session.preview) {
          row.append(element("small", session.preview.length > 160 ? session.preview.slice(0, 160) + "…" : session.preview));
        }
        const date = session.updatedAt ? new Date(session.updatedAt * 1000).toLocaleString("fr-FR") : "";
        row.append(element("small", [session.context, date, session.model, archived ? "Restaurer et reprendre" : ""].filter(Boolean).join(" · ")));
        target.append(row);
      }
    }
    function showWorkers() {
      if (!workers.length) return;
      const section = element("section");
      section.append(element("h3", t("Couloirs du coordinateur"), "group-label"));
      show(workers.map(({ title, ...worker }) => ({ ...worker, name: title })), section);
      list.append(section);
    }
    if (!append) {
      list.replaceChildren();
      showWorkers();
      const cached = canCache ? cachedSessions(scope, "codex").filter(({ id }) => !workerIds.has(id)) : [];
      if (cached.length) show(cached.map(({ id, title, updatedAt }) => ({ id, name: title, updatedAt })));
      else list.append(element("p", "Chargement…", "group-label"));
    }
    try {
      const page = await api("codex/sessions", {
        archived, search: search || null, cursor: append ? sessionsCursor : null,
        worktree: selectedWorktree, externalExec,
      });
      if (revision !== sessionsRevision) return;
      if (!append) {
        list.replaceChildren();
        showWorkers();
      }
      sessionsCursor = page.nextCursor;
      $("history-more").hidden = !sessionsCursor;
      if (canCache) rememberSessions(scope, "codex", page.data.map(({ id, name, preview, updatedAt }) =>
        ({ id, title: name || preview, updatedAt })), append);
      show(page.data.filter(({ id }) => !workerIds.has(id)));
      if (!list.children.length) list.append(element("p", "Aucune session trouvée.", "group-label"));
    } catch (error) {
      if (revision === sessionsRevision) {
        if (!append) {
          list.replaceChildren();
          showWorkers();
        }
        list.append(element("p", error.message, "group-label"));
      }
    }
  }

  async function loadWorktrees() {
    const select = $("codex-history-worktree");
    const dirs = await api("codex/worktrees");
    if ($("codex-history").hidden) return;
    options(select, [["", t("Ce dossier")], ...dirs.map((dir) => [dir, basename(dir.replaceAll("\\", "/"))])]);
    select.hidden = dirs.length === 0;
  }

  function historyId() {
    const value = $("history-search").value.trim();
    return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value) ? value : undefined;
  }

  function showApproval({ id, params }) {
    const command = Array.isArray(params.command) ? params.command.join(" ") : params.command;
    const network = params.networkApprovalContext;
    const context = network ? `Accès réseau · ${network.host}`
      : command || params.reason || "Modification de fichiers";
    const key = String(id);
    const owner = connection.id;
    approvals.get(key)?.close();
    const card = approvalCard($("codex-approvals"), t("Autorisation requise", "Permission required"), context);
    const { actions } = card;
    const choices = [
      ["Autoriser une fois", "accept", "Autorisé une fois"],
      ["Pour le fil", "acceptForSession", "Autorisé pour la session Codex"],
      ["Refuser", "decline", "Refusé"],
      ["Interrompre", "cancel", "Interrompu"],
    ];
    for (const [label, decision, result] of choices) {
      if (!params.vslightDecisions?.includes(decision)) continue;
      actions.append(button(label, async () => {
        for (const control of actions.children) control.disabled = true;
        try {
          await api("codex/approve", { id, decision, connection: owner });
          if (connection.id !== owner) return;
          message(result + " · " + context, "tool");
          card.close();
          approvals.delete(key);
        } catch (error) {
          report(error);
          for (const control of actions.children) control.disabled = false;
        }
      }, decision === "accept" ? "primary" : ""));
    }
    approvals.set(key, card);
  }

  function clearApprovals() {
    for (const card of approvals.values()) card.close();
    approvals.clear();
  }

  function receiveCodex(incoming) {
    const { method, params } = incoming;
    if (!params || typeof params !== "object") return;
    if ((method === "turn/started" || method === "turn/completed") && !params.turn) return;
    if (reconnecting && ["item/started", "item/agentMessage/delta", "item/completed", "turn/completed"].includes(method)) {
      reconnecting = false;
      if (method !== "turn/completed") codexState(true);
    }
    if (codexRelay && codexRelay.id === (params.threadId || currentThread)) codexRelay.update(method, params);
    if (method === "turn/started") {
      replies.clear();
      reconnecting = false;
      activeTurnId = params.turn.id;
      codexState(true, compacting ? "Compaction…" : undefined);
    }
    if (method === "error") {
      if (params.willRetry) {
        reconnecting = true;
        codexState(true, "Reconnexion automatique…");
        $("codex-state").title = params.error?.additionalDetails || params.error?.message || "";
      } else {
        reconnecting = false;
        codexState(runningTurn);
        message(params.error?.message, "error");
      }
    }
    if (method === "turn/completed") {
      const id = params.threadId || currentThread;
      if (!codexRelay && params.turn.status === "completed" && params.threadId) {
        linkedReply?.(params.threadId, replies.values()).catch(report);
      }
      if (params.turn.status === "completed") {
        for (const node of codexItems.values()) {
          formatRelayReply(node, node.textContent, workspace().root, openReference,
            id && linkedReply && ((text) => linkedReply(id, text))).then(scrollConversation);
        }
      }
      codexItems.clear();
      replies.clear();
      activeTurnId = pendingPrompt = pendingSteer = undefined;
      clearApprovals();
      finishReview(params.threadId || currentThread);
      compacting = false;
      $("codex-state").removeAttribute("title");
      const state = { interrupted: "Arrêté", failed: "Échec" }[params.turn.status];
      codexState(false, state);
      if (params.turn.error) message(params.turn.error.message, "error");
      refreshGit().catch(report);
      turnFinished?.();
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
      const key = String(params.requestId);
      approvals.get(key)?.close();
      approvals.delete(key);
    }
    if (method === "item/agentMessage/delta") {
      if (typeof params.itemId !== "string" || typeof params.delta !== "string") return;
      if (!codexRelay) replies.update(params.itemId, params.delta, true);
      if (!codexItems.has(params.itemId)) {
        if (codexItems.size >= 100) codexItems.delete(codexItems.keys().next().value);
        const node = message("");
        messageTime(node, Date.now());
        codexItems.set(params.itemId, node);
      }
      const node = codexItems.get(params.itemId);
      const delta = params.delta.slice(0, Math.max(0, 64_000 - node.textContent.length));
      if (node.firstChild) node.firstChild.appendData(delta);
      else node.append(delta);
      if (delta) scroll();
    }
    if (method === "item/completed") {
      const { item } = params;
      if (!item) return;
      if (item.type === "agentMessage") {
        if (!codexRelay) replies.update(item.id, item.text);
        const node = codexItems.get(item.id);
        const finalText = typeof item.text === "string" ? item.text.slice(0, 64_000) : "";
        if (node) {
          const streamed = node.textContent;
          const text = !finalText.trim() || streamed.startsWith(finalText) ? streamed : finalText;
          const id = params.threadId || currentThread;
          formatRelayReply(node, text,
            workspace().root, openReference, id && linkedReply && ((text) => linkedReply(id, text))).then(scrollConversation);
        } else if (finalText.trim()) {
          message(finalText, "assistant");
          scroll();
        }
        codexItems.delete(item.id);
      } else if (item.type === "commandExecution") {
        message([item.command, item.aggregatedOutput].filter(Boolean).join("\n"), "activity");
      } else if (item.type === "fileChange") {
        const node = message("", "activity");
        for (const { path } of Array.isArray(item.changes) ? item.changes : []) {
          const reference = fileReference(path);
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
      const thread = params.threadId || currentThread;
      if (!thread) return;
      if (!threadDiffs.has(thread) && threadDiffs.size >= 6) threadDiffs.delete(threadDiffs.keys().next().value);
      const changes = threadDiffs.get(thread) || new Map();
      threadDiffs.set(thread, changes);
      const id = params.turnId || activeTurnId || thread;
      const previous = changes.get(id);
      const number = previous?.number ?? (Array.from(changes.values()).at(-1)?.number || 0) + 1;
      if (!changes.has(id) && changes.size >= 8) changes.delete(changes.keys().next().value);
      changes.set(id, { id, number, diff: params.diff.slice(0, 96_000) });
      showDiffButton(thread);
    }
  }

  function finishReview(thread) {
    const ticket = reviewTicket;
    reviewTicket = undefined;
    if (ticket) reviews.finish(ticket, thread);
  }

  async function codexPrompt(text, expectedSessionId, image) {
    const generation = codexGeneration;
    const ticket = await reviews?.start("codex");
    if (generation !== codexGeneration) {
      if (ticket) reviews.finish(ticket);
      throw Error("Codex a été arrêté.");
    }
    reviewTicket = ticket;
    try {
      return await api("codex/prompt", {
        text, expectedSessionId, image, model: $("codex-model").value || null,
        effort: $("codex-effort").value || null, speed: $("codex-speed").value || null,
        reviewer: reviewer.value,
      });
    } catch (error) {
      if (reviewTicket === ticket) finishReview(currentThread);
      throw error;
    }
  }

  $("prompt-form").onsubmit = async (event) => {
    event.preventDefault();
    const text = $("prompt").value.trim();
    const image = images.data();
    if (!codexEnabled || reconnecting || resumeFailed || !images.canSend(image) || (!text && !image)) return;
    if (runningTurn && activeTurnId && !compacting && !codexRelay && !steering) {
      if (image) return;
      const generation = codexGeneration;
      const turnId = activeTurnId;
      const threadId = currentThread;
      steering = true;
      pendingSteer = text;
      $("prompt").value = "";
      codexState(true, $("codex-state").textContent);
      try {
        const input = await withMentions(text);
        const prompt = linkedUserPrompt ? await linkedUserPrompt(threadId, input) : input;
        if (generation !== codexGeneration) return;
        if (threadId !== currentThread || turnId !== activeTurnId) throw Error(t("Le fil destinataire a changé."));
        await api("codex/steer", { turnId, text: prompt });
        if (generation === codexGeneration) message(text, "user");
      } catch (error) {
        if (generation === codexGeneration) {
          $("prompt").value = [text, $("prompt").value].filter(Boolean).join("\n\n");
          report(error);
        }
      } finally {
        if (generation === codexGeneration) {
          steering = false;
          pendingSteer = undefined;
          draft?.flush();
          codexState(runningTurn, $("codex-state").textContent);
        }
      }
      return;
    }
    await sendPrompt(text, image, true);
  };

  async function sendPrompt(text, image, fromComposer = false) {
    if (!fromComposer) {
      await ensureStarted();
      await preparing;
      if (!codexEnabled || resumeFailed || reconnecting || busy() || steering) {
        throw Error(t("Cet agent est occupé ou indisponible."));
      }
      showCodexHistory(false);
    }
    if (runningTurn || openingSession || sendingPrompt || steering) return;
    const generation = codexGeneration;
    const threadId = currentThread;
    sendingPrompt = true;
    pendingPrompt = text;
    if (fromComposer) $("prompt").value = "";
    $("codex-options").open = false;
    const sent = message(text, "user");
    if (image) sentImage(sent, image, previewImage);
    const mode = reviewer.value;
    codexState(true, "Connexion…");
    try {
      const model = $("codex-model").value || null;
      const input = fromComposer ? await withMentions(text) : text;
      const prompt = fromComposer && linkedUserPrompt ? await linkedUserPrompt(threadId, input) : input;
      if (generation !== codexGeneration) return;
      if (threadId !== currentThread) throw Error(t("Le fil destinataire a changé."));
      const session = await codexPrompt(prompt, threadId ?? undefined, image);
      if (generation === codexGeneration) {
        if (image) images.clear(image);
        if (!currentThread && mode !== "user") saveReviewer(session.id, mode);
        currentThread = session.id;
        showDiffButton();
        renderAgents();
        setCodexReadOnly(false);
        const composer = $("prompt");
        const carryDraft = codexSessions.current === null && composer.value;
        if (carryDraft) composer.value = "";
        codexSessions.activate(session.id);
        if (carryDraft) composer.value = [composer.value, carryDraft].filter(Boolean).join("\n\n");
        codexSessions.name(session.id, text);
        renderAgents();
        if (model) threadModel = model;
        const state = $("codex-state").textContent;
        if (!runningTurn) codexState(false, state === codexFollowingLabel ? undefined : state);
      }
    } catch (error) {
      if (generation !== codexGeneration) return;
      pendingPrompt = undefined;
      if (codexReadOnly) report(error);
      else message(error.message, "error");
      sent.remove();
      codexState(false);
      $("prompt").value = [text, $("prompt").value].filter(Boolean).join("\n\n");
    } finally {
      if (generation === codexGeneration) {
        sendingPrompt = false;
        if (fromComposer) draft?.flush();
        codexState(runningTurn, $("codex-state").textContent);
      }
    }
  }

  $("prompt").onkeydown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $("prompt-form").requestSubmit();
    }
  };

  async function prepareConversation(result, focus) {
    const generation = codexGeneration;
    catalogReady = loadCatalog(generation).catch(report);
    const saved = preferredThread || result.saved;
    const manual = resumeRequested;
    resumeRequested = false;
    const skipped = saved && !manual && recovery.blocked(saved);
    if (saved && !skipped) {
      resumeFailed = true;
      const reopen = async () => {
        recovery.remember(saved);
        await openSession(saved).catch(report);
        if (generation === codexGeneration && resumeFailed) connection.unavailable(reopen);
      };
      await reopen();
    } else {
      if (skipped) {
        resumeFailed = true;
        try {
          await api("codex/new", {});
        } catch (error) {
          if (generation === codexGeneration) connection.unavailable(() => prepareConversation(result, focus));
          throw error;
        }
        if (generation !== codexGeneration) return;
        resumeFailed = false;
        preferredThread = undefined;
      }
      resetConversation();
      codexSessions.activate(null);
      restoreReviewer(null);
      restoreDraft();
      if (skipped) message(t("Le fil interrompu reste dans l’historique. Nouveau fil prêt."), "assistant");
      codexState(false);
    }
    if (generation !== codexGeneration) return;
    if (pendingEditorContext) {
      const input = $("prompt");
      input.value = [input.value, pendingEditorContext].filter(Boolean).join("\n\n");
      pendingEditorContext = "";
    }
    if (focus) $("prompt").focus();
  }

  function ensureStarted(focus = false) {
    if (codexEnabled) return Promise.resolve(true);
    if (starting) return starting;
    if (!workspace()?.trusted) return Promise.reject(Error(t("Les actions IA nécessitent un dossier de confiance.")));
    $("toggle-codex").disabled = true;
    starting = connection.start().then((result) => {
      if (!result) throw Error("Le démarrage de Codex a été interrompu.");
      setCodex(true);
      preparing = prepareConversation(result, focus).catch(report);
      return true;
    }).finally(() => {
      starting = undefined;
      $("toggle-codex").disabled = !workspace()?.trusted;
    });
    return starting;
  }

  $("toggle-codex").onclick = async () => {
    if (!codexEnabled) {
      await ensureStarted(true).catch(report);
      return;
    }
    $("toggle-codex").disabled = true;
    try {
      await api("codex/stop", {});
      setCodex(false);
    } catch (error) { report(error); }
    finally { $("toggle-codex").disabled = !workspace()?.trusted; }
  };
  $("new-codex").onclick = async () => {
    if (busy() || currentThread) return parallel().catch(report);
    const generation = codexGeneration;
    openingSession = true;
    codexState(false, "Nouveau fil…");
    try {
      await api("codex/new", {});
      if (generation !== codexGeneration) return;
      currentThread = threadModel = null;
      resumeFailed = false;
      preferredThread = undefined;
      connection.ready();
      showDiffButton();
      renderAgents();
      setCodexReadOnly(false);
      codexSessions.activate(null);
      restoreReviewer(null);
      restoreDraft();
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
    if (visible) {
      loadWorktrees().catch(report);
      loadSessions();
    }
  };
  $("codex-history-worktree").onchange = () => loadSessions();
  $("codex-history-exec").onchange = () => loadSessions();
  $("history-search").oninput = () => { $("codex-open-id").hidden = !historyId(); };
  $("codex-open-id").onclick = async () => {
    const id = historyId();
    if (!id) return;
    const path = $("codex-history-worktree").value || worktree;
    const archived = $("history-archived").checked;
    try {
      await parallel(id, { worktree: path, archived });
      showCodexHistory(false);
    } catch (error) { report(error); }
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

  async function deliver(member, text, canStart, stillActive, delivered, source) {
    if (recovery.blocked(member.id)) throw Error(t("Reprends ce fil manuellement depuis l’historique."));
    if (connection.needsResume) throw Error(t("Reprendre la conversation"));
    if ($("toggle-codex").disabled) throw Error("Codex est occupé.");
    if (!codexEnabled && canStart) {
      $("toggle-codex").disabled = true;
      try {
        if (!await connection.start()) throw Error("Codex a été arrêté.");
        setCodex(true);
        loadCatalog(codexGeneration).catch(report);
      } finally { $("toggle-codex").disabled = false; }
    }
    if (!codexEnabled || busy()) throw Error("Codex est arrêté ou occupé.");
    if (currentThread !== member.id) await openSession(member.id, false, member.title);
    if (!stillActive() || currentThread !== member.id) throw Error("Le fil n’est plus disponible.");

    const generation = codexGeneration;
    sendingPrompt = true;
    const sent = message(text, "user", source);
    codexState(true, "Connexion…");
    const parts = assistantReplies();
    let relay;
    const reply = new Promise((resolve, reject) => {
      relay = codexRelay = {
        id: member.id, reject,
        update(method, params) {
          const item = params.item;
          if (method === "item/agentMessage/delta" || (method === "item/completed" && item?.type === "agentMessage")) {
            parts.update(item?.id ?? params.itemId, item?.text ?? params.delta, !item);
          }
          if (method === "turn/completed") {
            if (params.turn.status === "completed") resolve(parts.values());
            else reject(Error(params.turn.error?.message || "Le tour Codex a été interrompu ou a échoué."));
          }
        },
      };
    });
    let accepted = false;
    try {
      const request = codexPrompt(text, member.id).then((result) => {
        const receipt = codexPromptReceipt(member, result);
        if (!receipt || generation !== codexGeneration || currentThread !== member.id) {
          throw Error(t("La remise n’a pas pu être confirmée.", "Delivery could not be confirmed."));
        }
        accepted = true;
        delivered(receipt);
        setCodexReadOnly(false);
        return result;
      });
      const [, response] = await Promise.all([request, reply]);
      return response;
    } finally {
      if (codexRelay === relay) codexRelay = undefined;
      if (generation === codexGeneration) {
        if (!accepted) sent.remove();
        sendingPrompt = false;
        codexState(runningTurn && accepted);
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
  return { get enabled() { return codexEnabled; }, get current() { return currentThread; }, get title() { return codexSessions.title; }, get sessions() { return codexSessions; }, busy, setCodex, openSession, receive: receiveCodex, message, addContext, deliver, restoreScroll: scrolling.restore,
    async startTab(id, { archived = false, title, prepare = false, initialMode, initialEffort, restore = false } = {}) {
      if (restore && id) {
        if (recovery.blocked(id)) throw Error(t("Reprends ce fil manuellement depuis l’historique."));
        preferredThread = id;
      }
      if (prepare) {
        openingSession = true;
        try {
          await ensureStarted();
          await preparing;
          if (!codexEnabled || currentThread) throw Error(t("Impossible d’ouvrir ce fil."));
          const generation = codexGeneration;
          if (initialEffort) {
            await catalogReady;
            if (generation !== codexGeneration) throw Error(t("Codex a été arrêté."));
            const selector = $("codex-effort");
            requireEffort(Array.from(selector.options, option => option.value), initialEffort, t);
            selector.value = initialEffort;
            renderCodexSettingsLabel();
          }
          const thread = await api("codex/prepare-thread", { title });
          if (generation !== codexGeneration) throw Error(t("Codex a été arrêté."));
          currentThread = thread.id;
          codexSessions.activate(thread.id, title);
          if (initialMode === "auto_review") rememberThreadPermission(sessionScope(), "codex", thread.id, "reviewer", initialMode);
          restoreReviewer(thread.id);
          showDiffButton();
        } finally {
          openingSession = false;
          codexState(false);
          renderAgents();
        }
        return;
      }
      await ensureStarted(!id);
      await preparing;
      if (id && !restore) await openSession(id, archived, title);
      if (!codexEnabled || (id && currentThread !== id)) throw Error(t("Impossible d’ouvrir ce fil."));
      if (id && isActive()) $("prompt").focus();
    },
    get writable() { return codexEnabled && !codexReadOnly; },
    prefer(id) { preferredThread = id; },
    ensureStarted, sendPrompt,
    matches: connection.matches,
    disconnect: connection.lost,
  };
}
