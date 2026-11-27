import { formatAgentReply } from "./agent-links.js";
import { createSessionStrip, setAgentToggle, setHistoryVisible } from "./session-strip.js";
import { cachedSessions, rememberSessions } from "./session-cache.js";
import { approvalCard } from "./approval-card.js";
import { agentConnection } from "./agent-connection.js";
import { agentClipboard } from "./agent-clipboard.js";
import { agentImages } from "./agent-images.js";

export function createAcpPanel({ key, name, api, report, root, sessionScope, canUseTerminal, openReference, changed, turnFinished, modelsChanged, withMentions, reviews, previewImage }) {
  const $ = (id) => document.getElementById(key + "-" + id);
  const call = (action, params) => api(key + "/" + action, params);
  const list = $("conversation");
  let enabled = false;
  let working = false;
  let connected = false;
  let epoch = 0;
  let commandList = [];
  let cursor;
  let historyRevision = 0;
  let draft;
  let scrollFrame;
  let emptySession;
  let emptyPrompt = "";
  let pendingContext = "";
  let preferredSession;
  let relayReply;
  let pendingPrompt;
  const connection = agentConnection({
    start: (id) => call("start", { connection: id }),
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
    select(id, title) {
      if (connected && id === sessions.current) showHistory(false);
      else open("load", { id }, title);
    },
  });

  agentClipboard({ bar: $("toggle").parentElement, log: list, prompt: $("prompt"), name,
    scope: () => sessions.current });

  let supportsImages = false;
  const images = agentImages({ prompt: $("prompt"), scope: () => sessions.current,
    available: () => supportsImages && connected && !working, previewImage });

  function showHistory(visible) {
    setHistoryVisible($("history"), $("history-button"), list, $("form"), visible, enabled && connected);
    if (!visible) historyRevision++;
  }

  function render(status = working ? "En cours…" : "Prêt") {
    images.update();
    setAgentToggle($("toggle"), name, enabled);
    for (const id of ["new", "history-button", "sessions"]) $(id).hidden = !enabled;
    $("terminal-mode").hidden = enabled || key === "claude" || !canUseTerminal();
    $("form").hidden = !enabled || !connected || !$("history").hidden;
    $("compact").hidden = !connected || !commandList.some((command) => command.name === "compact");
    $("state").textContent = status;
    $("cancel").hidden = !working || !connected;
    for (const id of ["send", "new", "history-button", "compact"]) $(id).disabled = working;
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
    $("empty").hidden = false;
  }

  function scroll() {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      list.scrollTop = list.scrollHeight;
      scrollFrame = undefined;
    });
  }

  function block(text, kind) {
    const node = document.createElement("div");
    node.className = "message " + kind;
    node.tabIndex = 0;
    node.textContent = text || "";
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
      formatAgentReply(draft.node, text, root(), openReference).then(scroll);
    }
    draft = null;
  }

  function options(values) {
    if (!Array.isArray(values)) return;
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
          if (generation === epoch) options(response.configOptions);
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
      if (category === "mode" && key === "claude") {
        mode = label.querySelector("select");
        mode.className = "permission-mode";
        mode.title = "Mode d’autorisation Claude Code";
      } else inputs.push(label);
    }
    $("config-options").replaceChildren(...inputs);
    $("mode").replaceChildren(...(mode ? [mode] : []));
    $("mode").hidden = !mode;
    $("settings-summary").textContent = summary.join(" · ") || "Réglages";
  }

  async function open(route, params, title) {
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
      options(response.configOptions || []);
      preferredSession = undefined;
      connection.ready();
      flush();
      showHistory(false);
    } catch (error) {
      if (generation === epoch) {
        if ($("history").hidden) block(error.message, "error");
        else $("history-results").prepend(document.createTextNode(error.message));
      }
    } finally {
      if (generation === epoch) {
        working = false;
        render();
        flushContext();
      }
    }
  }

  async function send(text, relay = false, image, fromComposer = false) {
    if (!connected || working || (!text.trim() && !image)) {
      if (relay) throw Error("Ce fil est occupé ou indisponible.");
      return;
    }
    const generation = epoch;
    flush();
    working = true;
    if (!relay) pendingPrompt = text;
    if (relay) {
      relayReply = { text: "", last: undefined };
      if (key !== "vibe") block(text, "user");
    }
    render();
    const sessionId = sessions.current;
    let ticket;
    try {
      const input = fromComposer ? await withMentions(text) : text;
      ticket = await reviews().start(key);
      if (generation !== epoch) throw Error("Cet agent a été arrêté.");
      const response = await call("prompt", { text: input, expectedSessionId: sessionId, image });
      if (generation !== epoch) {
        if (relay) throw Error("Cet agent a été arrêté.");
        return;
      }
      if (image) images.clear(image);
      flush();
      turnFinished();
      if (relay) {
        if (!["end_turn", "stop_sequence"].includes(response?.stopReason)) {
          throw Error("Tour terminé avec le statut " + (response?.stopReason || "inconnu") + ".");
        }
        return relayReply.text;
      }
    } catch (error) {
      if (relay) throw error;
      if (generation === epoch) {
        $("prompt").value = [text, $("prompt").value].filter(Boolean).join("\n\n");
        block(error.message, "error");
      }
    } finally {
      if (ticket) reviews().finish(ticket, sessionId);
      if (generation === epoch) {
        relayReply = pendingPrompt = undefined;
        clearApprovals();
        working = false;
        render();
        flushContext();
      }
    }
  }

  async function history(more = false) {
    const revision = ++historyRevision;
    const results = $("history-results");
    const scope = sessionScope();
    $("history-more").hidden = true;
    function show(entries) {
      for (const session of entries) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "history-row";
        row.textContent = session.title || "Session sans titre";
        if (session.updatedAt) {
          const date = document.createElement("small");
          date.textContent = new Date(session.updatedAt).toLocaleString("fr-FR");
          row.append(date);
        }
        row.onclick = () => {
          if (connected && session.sessionId === sessions.current) showHistory(false);
          else open("load", { id: session.sessionId }, session.title);
        };
        results.append(row);
      }
    }
    if (!more) {
      results.replaceChildren();
      const cached = cachedSessions(scope, key);
      if (cached.length) show(cached.map(({ id, title, updatedAt }) => ({ sessionId: id, title, updatedAt })));
      else results.textContent = "Chargement…";
    }
    try {
      const page = await call("list", { cursor: more ? cursor : null });
      if (revision !== historyRevision) return;
      if (!more) results.replaceChildren();
      cursor = page.nextCursor;
      $("history-more").hidden = !cursor;
      const sessions = page.sessions || [];
      rememberSessions(scope, key, sessions.map(({ sessionId, title, updatedAt }) =>
        ({ id: sessionId, title, updatedAt })), more);
      show(sessions);
      if (!results.children.length) results.textContent = "Aucune session dans ce dossier.";
    } catch (error) { if (revision === historyRevision) results.textContent = error.message; }
  }

  async function startConversation() {
    const result = await connection.start();
    if (!result) return;
    supportsImages = result.images === true;
    enabled = true;
    const generation = epoch;
    const saved = preferredSession;
    const reopen = async () => {
      if (saved) await open("load", { id: saved });
      else await open("connect");
      if (generation !== epoch) return;
      if (connected) $("prompt").focus();
      else connection.unavailable(reopen);
    };
    await reopen();
  }

  $("toggle").onclick = async () => {
    $("toggle").disabled = true;
    try {
      if (enabled) {
        await call("stop");
        stop();
      } else await startConversation();
    } catch (error) { report(error); }
    finally { $("toggle").disabled = false; }
  };
  $("new").onclick = () => open("new");
  $("compact").onclick = () => {
    $("settings").open = false;
    send("/compact");
  };
  $("cancel").onclick = async () => {
    const generation = epoch;
    try {
      await call("cancel");
      if (generation === epoch) clearApprovals();
    } catch (error) { report(error); }
  };
  $("form").onsubmit = (event) => {
    event.preventDefault();
    const prompt = $("prompt");
    const image = images.data();
    if (!connected || working || (!prompt.value.trim() && !image)) return;
    const text = prompt.value;
    prompt.value = "";
    submitPrompt(text, image, true);
  };

  function submitPrompt(text, image, fromComposer = false) {
    sessions.name(sessions.current, text);
    $("settings").open = false;
    if (key !== "vibe") {
      emptySession = undefined;
      flush();
      block(text, "user");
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
    connection.clear();
    enabled = connected = working = false;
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
    matches: connection.matches,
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
    prefer(id) { preferredSession = id; },
    get current() { return connected ? sessions.current : undefined; },
    get title() { return sessions.title; },
    get busy() { return working || $("toggle").disabled; },
    async deliver(id, title, text, canStart, stillActive) {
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
      return send(text, true);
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
      if (type === key + "-text") {
        if (typeof payload?.text !== "string") return;
        if (relayReply && payload.role === "agent_message_chunk") {
          if (relayReply.last != null && payload.messageId !== relayReply.last) relayReply.text += "\n";
          relayReply.last = payload.messageId;
          relayReply.text = (relayReply.text + payload.text).slice(-32_000);
        }
        if (draft?.role !== payload.role || draft?.messageId !== payload.messageId) {
          flush();
          draft = { role: payload.role, messageId: payload.messageId,
            node: block("", payload.role === "user_message_chunk" ? "user" : "assistant") };
          draft.node.append(document.createTextNode(""));
        }
        const content = draft.node.firstChild;
        content.appendData(payload.text.slice(0, Math.max(0, 64_000 - content.length)));
        scroll();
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
