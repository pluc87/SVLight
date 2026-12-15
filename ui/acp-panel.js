import { configureEffort } from "./worker-settings.js";
import { createSessionStrip, setAgentToggle, setHistoryVisible } from "./session-strip.js";
import { cachedSessions, rememberSessions } from "./session-cache.js";
import { approvalCard } from "./approval-card.js";
import { rememberThreadPermission, threadPermission } from "./thread-permissions.js";
import { agentConnection } from "./agent-connection.js";
import { agentClipboard } from "./agent-clipboard.js";
import { composerIndicators } from "./agent-composer.js";
import { agentImages, sentImage } from "./agent-images.js";
import { formatRelayReply, relayMessage } from "./agent-relay.js";
import { conversationScroll } from "./conversation-scroll.js";
import { messageTime } from "./message-time.js";
import { t } from "./i18n.js";
import { button, element } from "./dom.js";
import { acpPromptReceipt, zcodePromptReceipt } from "./thread-receipts.js";

export function createAcpPanel({ key, name, lookup, signal, parallel, api, report, root, sessionScope, canUseTerminal, openTerminal, connectZCode, openReference, changed, turnFinished, linkedReply, linkedUserPrompt, linkedWorkers, modelsChanged, withMentions, reviews, previewImage, pasteCommand, draft: durableDraft }) {
  const $ = (id) => lookup(key + "-" + id);
  const call = (action, params) => api(key + "/" + action, params);
  const list = $("conversation");
  const scrolling = conversationScroll(list, signal);
  const scroll = scrolling.update;
  let enabled = false;
  let working = false;
  let connected = false;
  let epoch = 0;
  let commandList = [];
  let cursor;
  let historyRevision = 0;
  let draft;
  let emptySession;
  let emptyPrompt = "";
  let pendingContext = "";
  let preferredSession;
  let freshSession = false;
  let relayReply;
  let pendingPrompt;
  let claudeTurn;
  let queuedPrompt;
  const queueNotice = key === "claude" ? element("div", "", "agent-prompt-queue") : null;
  const queueLabel = queueNotice && element("span");
  if (queueNotice) {
    queueLabel.setAttribute("role", "status");
    queueNotice.append(queueLabel, button(t("Modifier"), () => {
      restoreQueuedPrompt();
      $("prompt").focus();
      render();
    }, "outline"));
    $("prompt").after(queueNotice);
    queueNotice.hidden = true;
  }

  function restoreQueuedPrompt() {
    if (!queuedPrompt) return;
    const input = $("prompt");
    input.value = [queuedPrompt, input.value].filter(Boolean).join("\n\n");
    queuedPrompt = undefined;
  }
  const connection = agentConnection({
    signal,
    start: (id) => call("start", { connection: id, language: document.documentElement.lang }).catch((error) => {
      if (key === "claude" && error instanceof Error) error.message = t(error.message);
      throw error;
    }),
    toggle: $("toggle"),
    disconnected() {
      preferredSession = sessions.current || preferredSession;
      const interrupted = Boolean(pendingPrompt || relayReply);
      $("prompt").value = [pendingPrompt, $("prompt").value].filter(Boolean).join("\n\n");
      stop();
      return interrupted;
    },
  });

  function addContext(text) {
    if (!connected || working) {
      pendingContext = [pendingContext, text].filter(Boolean).join("\n\n");
      return false;
    }
    showHistory(false);
    const input = $("prompt");
    input.value = [input.value, text].filter(Boolean).join("\n\n");
    input.focus();
    return true;
  }

  function flushContext() {
    if (pendingContext && connected && !working) {
      const text = pendingContext;
      pendingContext = "";
      addContext(text);
    }
  }
  const sessions = createSessionStrip({
    tabs: $("sessions"),
    prompt: $("prompt"),
    durableDraft,
    select(id, title) {
      if (connected && id === sessions.current) showHistory(false);
      else if (sessions.current || working) parallel(id, { title }).catch(report);
      else open("load", { id }, title);
    },
  });

  const indicators = composerIndicators($("state"), $("mode"));
  $("state").before($("mode"));
  agentClipboard({ api, log: list, prompt: $("prompt"), name,
    scope: () => sessions.current, signal, pasteCommand });

  let supportsImages = false;
  let needsZCodeModel = false;
  let needsZCodeLogin = false;
  let automaticZCodeLoginUsed = false;
  let signingIn = false;
  const images = agentImages({ prompt: $("prompt"), scope: () => sessions.current,
    supported: () => supportsImages, available: () => supportsImages && connected && !working && !needsZCodeModel && !needsZCodeLogin,
    previewImage, signal, draft: durableDraft });

  function showHistory(visible) {
    setHistoryVisible($("history"), $("history-button"), list, $("form"), visible, enabled && connected);
    if (!visible) historyRevision++;
  }

  function render(status = working ? "En cours…" : "Prêt") {
    indicators.working(working);
    images.update();
    setAgentToggle($("toggle"), name, enabled);
    for (const id of ["new", "history-button", "sessions"]) $(id).hidden = !enabled;
    const login = key === "zcode" && (needsZCodeModel || needsZCodeLogin || signingIn);
    $("terminal-mode").hidden = !login && (enabled || key === "claude" || !canUseTerminal());
    $("terminal-mode").disabled = working || signingIn;
    $("terminal-mode").textContent = login ? t("Connexion Z.ai…") : "Terminal " + name;
    $("form").hidden = !enabled || !connected || !$("history").hidden;
    $("compact").hidden = !connected || !commandList.some((command) => command.name === "compact");
    $("state").textContent = signingIn ? t("Connexion Z.ai…") :
      needsZCodeLogin ? t("Reconnexion Z.ai requise") :
      needsZCodeModel && connected && status === "Prêt" ? t("Aucun modèle actif") : status;
    $("cancel").hidden = !working || !connected;
    for (const id of ["send", "compact"]) $(id).disabled = working;
    if (queueNotice) {
      queueNotice.hidden = !queuedPrompt;
      queueLabel.textContent = queuedPrompt ? t("En attente du prochain tour") + " · " + queuedPrompt.trim().replace(/\s+/g, " ").slice(0, 110) : "";
      $("send").disabled = working && (!claudeTurn || !!queuedPrompt);
      $("send").textContent = claudeTurn ? t("Mettre en file ↑") : t("Envoyer ↑");
      $("cancel").hidden = !claudeTurn || !connected;
      $("cancel").disabled = Boolean(claudeTurn?.forced || (claudeTurn?.cancelling && !claudeTurn.stalled));
      $("cancel").textContent = t(claudeTurn?.stalled ? "Arrêter Claude" : "Interrompre");
      $("cancel").title = $("cancel").textContent;
      $("send").title = $("send").textContent;
      status = claudeTurn?.stalled ? t("Claude ne confirme pas l’interruption.") :
        claudeTurn?.cancelling ? t("Interruption demandée…") : status;
      $("state").textContent = status;
    }
    if (needsZCodeModel || needsZCodeLogin) $("send").disabled = true;
    $("new").title = t("Nouveau fil", "New conversation");
    for (const parent of [$("config-options"), $("mode")]) {
      for (const input of parent.querySelectorAll("select, input")) input.disabled = working;
    }
    sessions.setBusy(working);
    changed();
  }

  function clearApprovals() {
    $("approvals").replaceChildren();
    $("approvals").hidden = true;
  }

  function reset() {
    draft = null;
    list.replaceChildren($("empty"));
    scrolling.reset();
    $("empty").hidden = false;
  }

  function block(text, kind, source, timestamp = Date.now()) {
    const node = kind === "user" && relayMessage(text || "", source) || document.createElement("div");
    if (!node.classList.contains("relay-message")) {
      node.className = "message " + kind;
      node.tabIndex = 0;
      node.textContent = text || "";
    }
    if (kind === "user" || kind === "assistant") messageTime(node, timestamp);
    $("empty").hidden = true;
    list.append(node);
    const activity = kind.includes("activity");
    const group = list.querySelectorAll(activity ? ".message.activity" : ".message:not(.activity)");
    if (group.length > (activity ? 60 : 250)) group[0].remove();
    if (!activity || $("details").checked) scroll();
    return node;
  }

  function flush() {
    if (draft?.role === "agent_message_chunk") {
      const text = draft.node.textContent;
      const id = sessions.current;
      formatRelayReply(draft.node, text, root(), openReference, id && ((items) => linkedReply(id, items))).then(scroll);
    } else if (draft?.role === "user_message_chunk") {
      const relay = relayMessage(draft.node.textContent);
      if (relay) {
        if (draft.node.dataset.messageTime) relay.dataset.messageTime = draft.node.dataset.messageTime;
        draft.node.replaceWith(relay);
      }
    }
    draft = null;
  }

  function options(values) {
    if (!Array.isArray(values)) return;
    if (key === "zcode") {
      const model = values.find((entry) => entry.category === "model");
      needsZCodeModel = !model?.options?.some((entry) => entry.value === model.currentValue);
    }
    const labels = { model: "Modèle", thinking: "Intensité", mode: key === "claude" ? "Autorisations" : "Mode", speed: "Vitesse" };
    const efforts = { default: "Par défaut", low: "Faible", medium: "Moyenne", high: "Élevée", none: "Aucune" };
    const summary = [];
    const inputs = [];
    let mode;
    for (const option of values) {
      const category = option.category === "thought_level" ? "thinking" : option.category || option.id;
      if (!Object.hasOwn(labels, category) || !Array.isArray(option.options)) continue;
      const entries = option.options.flatMap((entry) => entry.options || [entry]);
      if (!entries.length) continue;
      const label = document.createElement("label");
      label.textContent = labels[category];
      const change = async (value) => {
        const generation = epoch;
        working = true;
        render("Réglage…");
        try {
          const response = await call("config", { id: option.id, value });
          if (generation === epoch) {
            options(response.configOptions);
            if (category === "mode") {
              const applied = response.configOptions?.find((entry) => entry.id === option.id)?.currentValue;
              if (typeof applied === "string") rememberThreadPermission(sessionScope(), key, sessions.current, option.id, applied);
            }
          }
        } catch (error) {
          if (generation === epoch) report(error);
        } finally {
          if (generation === epoch) {
            working = false;
            render();
            flushContext();
          }
        }
      };
      const active = entries.find((entry) => entry.value === option.currentValue);
      if (category === "model") modelsChanged(key, entries);
      if (category === "thinking") {
        label.className = "effort-control";
        const output = document.createElement("output");
        const input = document.createElement("input");
        input.type = "range";
        input.min = 0;
        input.max = entries.length - 1;
        input.value = Math.max(0, entries.indexOf(active));
        input.setAttribute("aria-label", "Intensité " + name);
        const update = () => {
          const entry = entries[Number(input.value)];
          output.textContent = efforts[entry.value] || entry.name;
          input.setAttribute("aria-valuetext", output.textContent);
        };
        update();
        input.oninput = update;
        input.onchange = () => change(entries[Number(input.value)].value);
        label.append(output, input);
        summary.push(output.textContent);
      } else {
        const input = document.createElement("select");
        input.setAttribute("aria-label", labels[category] + " " + name);
        input.replaceChildren(...entries.map((entry) => new Option(entry.name, entry.value)));
        input.value = option.currentValue;
        input.onchange = () => change(input.value);
        label.append(input);
        if (active && category === "model") summary.unshift(active.name);
      }
      if (category === "mode") {
        mode = label.querySelector("select");
        mode.className = "permission-mode";
        if (key === "zcode") mode.dataset.zcodeModes = "";
        mode.title = t("Mode d’autorisation") + " · " + name;
      } else inputs.push(label);
    }
    $("config-options").replaceChildren(...inputs);
    indicators.permission(mode);
    $("mode").hidden = !mode;
    $("settings-summary").textContent = summary.join(" · ") || "Réglages";
  }

  let openFailure;
  async function open(route, params, title, initialMode, initialEffort) {
    openFailure = undefined;
    if (working) return;
    if (route === "new" && connected && emptySession === sessions.current && emptySession) {
      showHistory(false);
      $("prompt").focus();
      return;
    }
    const generation = epoch;
    clearApprovals();
    reset();
    working = true;
    connected = false;
    commandList = [];
    render("Ouverture…");
    try {
      const response = await call(route, params);
      if (generation !== epoch) return;
      connected = true;
      if (emptySession && emptySession !== response.sessionId) {
        emptyPrompt = $("prompt").value;
        sessions.remove(emptySession);
      }
      emptySession = key === "opencode" && response.vslightNew ? response.sessionId : undefined;
      const replayedTitle = list.querySelector(".message.user")?.textContent;
      sessions.activate(response.sessionId, title || replayedTitle);
      if (emptySession && emptyPrompt) {
        $("prompt").value = emptyPrompt;
        emptyPrompt = "";
      }
      let configuration = response.configOptions || [];
      const byMode = (entry) => (entry.category || entry.id) === "mode";
      const mode = configuration.find(byMode);
      if (key === "claude" && initialMode === "auto" && mode && !offersMode(mode, "auto")) initialMode = "default";
      if (initialMode && (!mode || !offersMode(mode, initialMode))) throw Error(t("Le mode automatique demandé pour ce couloir est indisponible."));
      if (mode) {
        const stored = initialMode || threadPermission(sessionScope(), key, response.sessionId, mode.id);
        if (stored && stored !== mode.currentValue && offersMode(mode, stored)) {
          configuration = (await call("config", { id: mode.id, value: stored })).configOptions || configuration;
          if (generation !== epoch) return;
        }
        if (initialMode) {
          if (configuration.find(byMode)?.currentValue !== initialMode) throw Error(t("L’agent n’a pas appliqué le mode du couloir."));
          rememberThreadPermission(sessionScope(), key, response.sessionId, mode.id, initialMode);
        }
      }
      if (initialEffort) {
        configuration = await configureEffort(configuration, initialEffort, params => call("config", params), t);
        if (generation !== epoch) return;
        if (initialMode && configuration.find(byMode)?.currentValue !== initialMode) throw Error(t("L’agent n’a pas appliqué le mode du couloir."));
      }
      options(configuration);
      preferredSession = undefined;
      freshSession = false;
      connection.ready();
      flush();
      showHistory(false);
    } catch (error) {
      if (generation === epoch) {
        connected = false;
        if (error.threadLocked) openFailure = error;
        if (initialMode || initialEffort) throw error;
        if ($("history").hidden) block(t(error.message), "error");
        else $("history-results").prepend(document.createTextNode(t(error.message)));
      }
    } finally {
      if (generation === epoch) {
        working = false;
        render();
        flushContext();
      }
    }
  }

  async function send(text, relay = false, image, fromComposer = false, delivered, source) {
    if (needsZCodeModel || needsZCodeLogin) throw Error(t("ZCode attend un modèle actif. Vérifie la connexion Z.ai."));
    if (!connected || working || (!text.trim() && !image)) {
      if (relay) throw Error("Ce fil est occupé ou indisponible.");
      return;
    }
    const generation = epoch;
    const turn = key === "claude" ? { id: crypto.randomUUID() } : undefined;
    claudeTurn = turn;
    let nextAllowed = false;
    let reconnect = false;
    flush();
    working = true;
    if (!relay) pendingPrompt = text;
    relayReply = { suppressesUserEcho: relay || key === "vibe" || Boolean(image) };
    const sent = relay || key === "vibe" || image ? block(text, "user", source) : null;
    if (image) sentImage(sent, image, previewImage);
    render();
    const sessionId = sessions.current;
    let ticket;
    try {
      const input = fromComposer ? await withMentions(text) : text;
      const prompt = fromComposer && !relay && linkedUserPrompt ? await linkedUserPrompt(sessionId, input) : input;
      ticket = await reviews().start(key);
      if (generation !== epoch) throw Error("Cet agent a été arrêté.");
      const response = turn?.cancelling ? { stopReason: "cancelled" } :
        await call("prompt", { text: prompt, expectedSessionId: sessionId, image, turnId: turn?.id });
      if (generation !== epoch || sessions.current !== sessionId) {
        if (relay) throw Error("Cet agent a été arrêté.");
        return;
      }
      if (key === "zcode" && response?.loginRequired) {
        needsZCodeLogin = true;
        reconnect = fromComposer && !automaticZCodeLoginUsed;
        throw Error(t("Z.ai n’a pas fourni de jeton projet. Reconnecte le compte dans cet onglet."));
      }
      if (image && response?.stopReason !== "cancelled") images.clear(image);
      flush();
      turnFinished();
      nextAllowed = ["end_turn", "stop_sequence", "cancelled"].includes(response?.stopReason);
      if (turn?.cancelling && response?.stopReason === "cancelled" && !relay) block(t("Tour interrompu."), "tool");
      const parts = Array.isArray(response?.vslightReply) ? response.vslightReply : [];
      if (relay) {
        if (!["end_turn", "stop_sequence"].includes(response?.stopReason)) {
          if (response?.stopReason === "cancelled") {
            const error = Error(t("Le destinataire a annulé le tour avant de répondre."));
            error.deliveryCancelled = true;
            throw error;
          }
          throw Error("Tour terminé avec le statut " + (response?.stopReason || "inconnu") + ".");
        }
        const member = { agent: key, id: sessionId };
        const receipt = key === "zcode" ? zcodePromptReceipt(member, response, sessions.current) :
          acpPromptReceipt(member, response, sessions.current);
        if (!receipt) throw Error(t("La remise n’a pas pu être confirmée.", "Delivery could not be confirmed."));
        delivered(receipt);
        return parts;
      }
      if (["end_turn", "stop_sequence"].includes(response?.stopReason)) {
        linkedReply(sessionId, parts).catch(report);
      }
    } catch (error) {
      if (generation === epoch && !turn?.forced && !error.deliveryCancelled) {
        if (!relay) {
          sent?.remove();
          $("prompt").value = [text, $("prompt").value].filter(Boolean).join("\n\n");
        }
        block(t(error.message), "error");
      }
      if (relay) throw error;
    } finally {
      if (ticket) reviews().finish(ticket, sessionId);
      clearTimeout(turn?.timer);
      if (generation === epoch) {
        claudeTurn = undefined;
        relayReply = pendingPrompt = undefined;
        clearApprovals();
        working = false;
        const next = nextAllowed && !turn?.forced ? queuedPrompt : undefined;
        if (next) {
          queuedPrompt = undefined;
          submitPrompt(next, undefined, true);
        } else restoreQueuedPrompt();
        render();
        flushContext();
      }
    }
    if (reconnect && generation === epoch) await reconnectZCode();
  }

  async function history(more = false) {
    const revision = ++historyRevision;
    const results = $("history-results");
    const scope = sessionScope();
    const workers = linkedWorkers?.() ?? [];
    const workerIds = new Set(workers.map(({ id }) => id));
    $("history-more").hidden = true;
    function show(entries, target = results) {
      for (const session of entries) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "history-row";
        row.textContent = session.title || "Session sans titre";
        if (session.context) row.append(element("small", session.context));
        if (session.updatedAt) {
          const date = document.createElement("small");
          date.textContent = new Date(session.updatedAt).toLocaleString("fr-FR");
          row.append(date);
        }
        row.onclick = () => {
          if (connected && session.sessionId === sessions.current) showHistory(false);
          else if (sessions.current || working) parallel(session.sessionId, { title: session.title })
            .then(() => showHistory(false)).catch(report);
          else open("load", { id: session.sessionId }, session.title);
        };
        target.append(row);
      }
    }
    function showWorkers() {
      if (!workers.length) return;
      const section = element("section");
      section.append(element("h3", t("Couloirs du coordinateur"), "group-label"));
      show(workers.map(({ id, title, context }) => ({ sessionId: id, title, context })), section);
      results.append(section);
    }
    if (!more) {
      results.replaceChildren();
      showWorkers();
      const cached = cachedSessions(scope, key).filter(({ id }) => !workerIds.has(id));
      if (cached.length) show(cached.map(({ id, title, updatedAt }) => ({ sessionId: id, title, updatedAt })));
      else results.append(element("p", t("Chargement…"), "group-label"));
    }
    try {
      const page = await call("list", { cursor: more ? cursor : null });
      if (revision !== historyRevision) return;
      if (!more) {
        results.replaceChildren();
        showWorkers();
      }
      cursor = page.nextCursor;
      $("history-more").hidden = !cursor;
      const sessions = page.sessions || [];
      rememberSessions(scope, key, sessions.map(({ sessionId, title, updatedAt }) =>
        ({ id: sessionId, title, updatedAt })), more);
      show(sessions.filter(({ sessionId }) => !workerIds.has(sessionId)));
      if (!results.children.length) results.textContent = "Aucune session dans ce dossier.";
    } catch (error) {
      if (revision !== historyRevision) return;
      if (!more) {
        results.replaceChildren();
        showWorkers();
      }
      results.append(element("p", t(error.message), "group-label"));
    }
  }

  function offersMode(mode, value) {
    return mode.options?.some((entry) =>
      entry.value === value || entry.options?.some((item) => item.value === value));
  }

  async function startConversation(title, initialMode, signIn = false, initialEffort) {
    const result = await connection.start();
    if (!result) return;
    supportsImages = result.images === true;
    enabled = true;
    const generation = epoch;
    const saved = preferredSession;
    if (signIn && key === "vibe") {
      try {
        render(t("Connexion à Mistral…"));
        await call("authenticate");
      } catch (error) {
        await call("stop");
        stop();
        throw error;
      }
      if (generation !== epoch) return;
    }
    const reopen = async () => {
      if (saved) await open("load", { id: saved }, title);
      else await open(freshSession ? "new" : "connect", undefined, title, freshSession ? initialMode : undefined, freshSession ? initialEffort : undefined);
      if (generation !== epoch) return;
      if (connected) $("prompt").focus();
      else connection.unavailable(reopen);
    };
    await reopen();
    if (signIn && key === "zcode" && needsZCodeModel && generation === epoch) {
      const identity = await api("profile/identity", { agent: key });
      if (identity?.configured === false) await reconnectZCode();
    }
  }

  $("toggle").onclick = async () => {
    $("toggle").disabled = true;
    try {
      if (enabled) {
        await call("stop");
        stop();
      } else {
        automaticZCodeLoginUsed = false;
        await startConversation(undefined, undefined, true);
      }
    } catch (error) { report(error); }
    finally { $("toggle").disabled = false; }
  };
  $("terminal-mode").onclick = async () => {
    if (working || signingIn) return;
    if (key === "zcode" && (needsZCodeModel || needsZCodeLogin)) {
      return reconnectZCode();
    }
    try {
      if (enabled) {
        await call("stop");
        stop();
      }
      openTerminal();
    } catch (error) { report(error); }
  };

  async function reconnectZCode() {
    automaticZCodeLoginUsed = true;
    const saved = sessions.current || preferredSession;
    const title = sessions.title;
    signingIn = true;
    $("toggle").disabled = true;
    try {
      if (enabled) {
        await call("stop");
        stop();
      }
      preferredSession = saved;
      render();
      await connectZCode();
      needsZCodeLogin = false;
      if (!signal?.aborted) await startConversation(title);
    } catch (error) {
      needsZCodeLogin = true;
      report(error);
    } finally {
      signingIn = false;
      $("toggle").disabled = false;
      render();
    }
  }
  $("new").onclick = () => working || connected && !emptySession
    ? parallel().catch(report) : open("new");
  $("compact").onclick = () => {
    $("settings").open = false;
    send("/compact");
  };
  $("cancel").onclick = async () => {
    if (key === "claude") {
      const turn = claudeTurn;
      if (!turn) return;
      if (turn.stalled) {
        const generation = epoch;
        preferredSession = sessions.current;
        turn.forced = true;
        render();
        try {
          await call("stop");
          if (generation === epoch) stop();
        } catch (error) {
          turn.forced = false;
          if (generation === epoch) render();
          report(error);
        }
        return;
      }
      if (turn.cancelling) return;
      turn.cancelling = true;
      turn.timer = setTimeout(() => {
        if (claudeTurn !== turn) return;
        turn.stalled = true;
        render();
      }, 8_000);
      render();
      if (turn.started) await interruptClaude(turn);
      return;
    }
    const generation = epoch;
    try {
      await call("cancel");
      if (generation === epoch) clearApprovals();
    } catch (error) { report(error); }
  };
  async function interruptClaude(turn) {
    try {
      await call("cancel", { turnId: turn.id });
      if (claudeTurn === turn) clearApprovals();
    } catch (error) {
      if (claudeTurn !== turn) return;
      clearTimeout(turn.timer);
      turn.stalled = true;
      render();
      report(error);
    }
  }
  $("form").onsubmit = (event) => {
    event.preventDefault();
    const prompt = $("prompt");
    const image = images.data();
    if (!connected || needsZCodeModel || needsZCodeLogin || !images.canSend(image)) return;
    if (working) {
      if (!claudeTurn || queuedPrompt || image || !prompt.value.trim()) return;
      queuedPrompt = prompt.value;
      prompt.value = "";
      render();
      return;
    }
    if (!prompt.value.trim() && !image) return;
    const text = prompt.value;
    prompt.value = "";
    submitPrompt(text, image, true).finally(() => durableDraft?.flush());
  };

  function submitPrompt(text, image, fromComposer = false) {
    sessions.name(sessions.current, text);
    $("settings").open = false;
    if (key !== "vibe") {
      emptySession = undefined;
      flush();
      if (!image) block(text, "user");
    }
    return send(text, false, image, fromComposer);
  }
  $("prompt").onkeydown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $("form").requestSubmit();
    }
  };
  $("history-button").onclick = () => {
    const visible = $("history").hidden;
    showHistory(visible);
    if (visible) history();
  };
  $("history-more").onclick = () => history(true);
  $("details").onchange = () => list.classList.toggle("show-activity", $("details").checked);

  function stop() {
    epoch++;
    clearTimeout(claudeTurn?.timer);
    claudeTurn = undefined;
    restoreQueuedPrompt();
    connection.clear();
    enabled = connected = working = false;
    needsZCodeModel = needsZCodeLogin = false;
    relayReply = pendingPrompt = undefined;
    if (emptySession) {
      emptyPrompt = $("prompt").value;
      sessions.remove(emptySession);
      emptySession = undefined;
    }
    sessions.suspend();
    flush();
    $("settings").open = false;
    showHistory(false);
    clearApprovals();
    render("Arrêté");
  }

  return {
    restoreScroll: scrolling.restore,
    matches: connection.matches,
    async startTab(id, { title, prepare, initialMode, initialEffort } = {}) {
      preferredSession = id;
      freshSession = !id;
      $("toggle").disabled = true;
      try {
        await startConversation(title, prepare && !id ? initialMode : undefined, false, prepare && !id ? initialEffort : undefined);
        if (!connected && openFailure) throw openFailure;
        if (!connected || (id && sessions.current !== id)) throw Error(t("Impossible d’ouvrir ce fil."));
      } finally { $("toggle").disabled = false; }
    },
    get running() { return enabled; },
    async sendPrompt(text) {
      if ($("toggle").disabled || working) throw Error(t("Cet agent est occupé ou indisponible."));
      if (!enabled) {
        $("toggle").disabled = true;
        try { await startConversation(); }
        finally { $("toggle").disabled = false; }
      }
      if (!connected || working) throw Error(t("Cet agent est occupé ou indisponible."));
      showHistory(false);
      await submitPrompt(text);
    },
    prefer(id, fresh = false) { preferredSession = id; freshSession = fresh; },
    get current() { return connected ? sessions.current : undefined; },
    get title() { return sessions.title; },
    get busy() { return working || $("toggle").disabled; },
    async deliver(id, title, text, canStart, stillActive, delivered, source) {
      if (connection.needsResume) throw Error("Reprends d’abord la conversation de cet agent.");
      if ($("toggle").disabled) throw Error("Cet agent est occupé.");
      if (!enabled && canStart) {
        $("toggle").disabled = true;
        try {
          const result = await connection.start();
          if (!result) throw Error("Cet agent a été arrêté.");
          supportsImages = result.images === true;
          enabled = true;
        } finally {
          $("toggle").disabled = false;
          render();
        }
      }
      if (!enabled || working) throw Error("Cet agent est arrêté ou occupé.");
      if (!connected || sessions.current !== id) await open("load", { id }, title);
      if (!connected || sessions.current !== id) throw Error("Impossible de reprendre le fil.");
      if (!stillActive()) throw Error("Échange suspendu.");
      return send(text, true, undefined, false, delivered, source);
    },
    async openLinked(id, title) {
      if (!enabled || working) throw Error("Démarre cet agent et attends la fin de son action.");
      if (sessions.current !== id || !connected) await open("load", { id }, title);
      if (!connected || sessions.current !== id) throw Error("Impossible d’ouvrir ce fil.");
      showHistory(false);
    },
    addContext,
    stop,
    handle({ type, payload, connection: owner }) {
      if (type === key + "-disconnected") {
        connection.lost();
        return;
      }
      if (!enabled) return;
      if (type === key + "-prompt-started") {
        const turn = claudeTurn;
        if (turn?.id === payload) {
          turn.started = true;
          if (turn.cancelling) interruptClaude(turn);
        }
        return;
      }
      if (type === key + "-text") {
        if (typeof payload?.text !== "string") return;
        if (relayReply?.suppressesUserEcho && payload.role === "user_message_chunk") return;
        if (draft?.role !== payload.role || draft?.messageId !== payload.messageId) {
          flush();
          draft = { role: payload.role, messageId: payload.messageId,
            node: block("", payload.role === "user_message_chunk" ? "user" : "assistant", undefined,
              payload.timestamp ?? (connected ? Date.now() : null)) };
          draft.node.append(document.createTextNode(""));
        }
        const content = draft.node.firstChild;
        content.appendData(payload.text.slice(0, Math.max(0, 64_000 - content.length)));
        scroll();
      } else if (type === key + "-prompt-finished") {
        flush();
      } else if (type === key + "-activity") {
        flush();
        block(payload || "Outil " + name, "tool activity");
      } else if (type === key + "-commands") {
        commandList = Array.isArray(payload) ? payload : [];
        $("compact").hidden = !connected || !commandList.some((command) => command.name === "compact");
      } else if (type === key + "-options") {
        options(payload);
      } else if (type === key + "-permission") {
        flush();
        const title = payload.title || name + " demande une autorisation";
        const card = approvalCard($("approvals"), title, payload.context === title ? "" : payload.context);
        const { actions } = card;
        const labels = {
          allow_once: "Autoriser une fois", allow_always: "Toujours autoriser",
          reject_once: "Refuser", reject_always: "Toujours refuser",
        };
        const choices = payload.options.map((option) => [labels[option.kind], option.optionId]);
        if (!payload.options.some((option) => option.kind === "reject_once")) choices.push(["Refuser", null]);
        for (const [label, option] of choices) {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = label;
          button.classList.toggle("primary", label === labels.allow_once);
          button.onclick = async () => {
            for (const control of actions.children) control.disabled = true;
            try {
              await call("approve", { id: payload.id, option, connection: owner });
              if (connection.id !== owner) return;
              block(label + " · " + title, "tool");
              card.close();
            } catch (error) {
              report(error);
              for (const control of actions.children) control.disabled = false;
            }
          };
          actions.append(button);
        }
      }
    },
  };
}
