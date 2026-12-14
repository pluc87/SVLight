#!/usr/bin/env node
import { resolve } from "node:path";
import {
  PersistentStore,
  auditSimEvent,
  buildReplyChunks,
  createJsonLineTransport,
  createRng,
  loadEnvConfig,
  parseSimDirective,
  safeWriteWorkspaceFile,
  sleep,
} from "./sim-engine.mjs";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-V")) {
  process.stdout.write("acp-sim 0.1.0-endurance\n");
  process.exit(0);
}

function detectAgent() {
  const idx = args.indexOf("--agent");
  if (idx >= 0 && args[idx + 1]) return args[idx + 1].toLowerCase();
  if (process.env.SVLIGHT_SIM_AGENT) return process.env.SVLIGHT_SIM_AGENT.toLowerCase();
  if (args[0] === "acp" || args.includes("--standalone")) return "opencode";
  if (args.includes("--prompt") && args.includes("--output")) return "vibe";
  return "claude";
}

const agent = detectAgent();
const isOneShotEditorAction =
  args.includes("--print") ||
  (args.includes("--prompt") && args.includes("--output")) ||
  (args.includes("--standalone") && args.includes("run"));

if (isOneShotEditorAction) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("end", () => {
    const directive = parseSimDirective(input, loadEnvConfig());
    const text =
      directive.replyText ||
      `Avis ponctuel déterministe (${agent}) · id=${directive.id} [ENDURANCE_ACK id=${directive.id}]`;
    auditSimEvent({ agent, event: "editor_action", messageId: directive.id });
    if (agent === "claude") {
      process.stdout.write(`${JSON.stringify({ structured_output: { text } })}\n`);
    } else if (agent === "vibe") {
      process.stdout.write(
        `${JSON.stringify([{ role: "user" }, { role: "assistant", content: [{ text: JSON.stringify({ text }) }] }])}\n`
      );
    } else {
      process.stdout.write(`${JSON.stringify({ type: "text", part: { text: JSON.stringify({ text }) } })}\n`);
    }
    process.exit(0);
  });
  process.stdin.resume();
} else {
  startAcpServer();
}

function startAcpServer() {
const envConfig = loadEnvConfig();
const rng = createRng(process.env.SVLIGHT_SIM_SEED || process.env.SIM_SEED || envConfig.seed || `acp-${agent}`);
const store = new PersistentStore(agent, `${agent}-sessions.json`);
const EMPTY_STORE = { sessions: {} };

const activeSessions = new Set();
const activePrompts = new Map(); // sessionId -> { controller, turnId }
const pendingServerRequests = new Map();
let nextServerReqId = 20_000;
let turnCounter = 0;

function canonical(p) {
  return resolve(String(p || process.cwd()));
}

function samePath(a, b) {
  return canonical(a).replace(/\\/g, "/").toLowerCase() === canonical(b).replace(/\\/g, "/").toLowerCase();
}

function nowIso() {
  return new Date().toISOString();
}

function defaultConfigOptions(currentMode = "ask", currentModel = `sim-${agent}-1`) {
  return [
    {
      id: "mode",
      category: "mode",
      name: "Mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "ask", name: "Demander" },
        { value: "auto", name: "Automatique" },
        { value: "plan", name: "Plan" },
      ],
    },
    {
      id: "model",
      category: "model",
      name: "Modèle",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: `sim-${agent}-1`, name: `Sim ${agent} 1` },
        { value: `sim-${agent}-fast`, name: `Sim ${agent} Fast` },
      ],
    },
  ];
}

function cleanup() {
  for (const sid of activeSessions) store.releaseWriterLock(sid);
  activeSessions.clear();
  for (const [, p] of activePrompts) p.controller.abort();
  activePrompts.clear();
  for (const [, req] of pendingServerRequests) req.reject(new Error("closed"));
  pendingServerRequests.clear();
}

process.on("exit", cleanup);

const transport = createJsonLineTransport(handleMessage, () => {
  cleanup();
  process.exit(0);
});

function replyOk(id, result) {
  transport.write({ jsonrpc: "2.0", id, result });
}

function replyErr(id, code, message, data) {
  const error = { code, message };
  if (data) error.data = data;
  transport.write({ jsonrpc: "2.0", id, error });
}

function notify(method, params) {
  transport.write({ jsonrpc: "2.0", method, params });
}

function sendPermissionRequest(params, signal) {
  const id = ++nextServerReqId;
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const onAbort = () => {
      pendingServerRequests.delete(id);
      rejectPromise(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pendingServerRequests.set(id, {
      resolve(val) {
        signal?.removeEventListener("abort", onAbort);
        resolvePromise(val);
      },
      reject(err) {
        signal?.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    });
    transport.write({ jsonrpc: "2.0", id, method: "session/request_permission", params });
  });
}

async function handleMessage(msg) {
  if (!msg.method && msg.id !== undefined) {
    const key = pendingServerRequests.has(msg.id) ? msg.id : Number(msg.id);
    const pending = pendingServerRequests.get(key);
    if (pending) {
      pendingServerRequests.delete(key);
      if (msg.error) pending.reject(new Error(msg.error.message || "Erreur"));
      else pending.resolve(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;

  switch (method) {
    case "initialize": {
      auditSimEvent({ agent, event: "initialize" });
      replyOk(id, {
        protocolVersion: 1,
        agentInfo: { name: `${agent}-sim`, version: "0.1.0-endurance" },
        agentCapabilities: { promptCapabilities: { image: true } },
        authMethods: agent === "vibe" ? [{ id: "browser-auth", name: "Connexion navigateur simulée" }] : [],
      });
      return;
    }

    case "authenticate": {
      auditSimEvent({ agent, event: "authenticate" });
      if (envConfig.authExpired || process.env.SVLIGHT_SIM_AUTH_EXPIRED === "1") {
        replyErr(id, -32001, "Authentification annulée (simulation).");
      } else {
        replyOk(id, { authenticated: true });
      }
      return;
    }

    case "session/new": {
      const cwd = canonical(params.cwd || process.cwd());
      const session = store.mutate(EMPTY_STORE, (state) => {
        state.nextSeq = (state.nextSeq || 0) + 1;
        const seqRng = createRng(`${process.env.SVLIGHT_SIM_SEED || envConfig.seed || `acp-${agent}`}:${store.dir}:session:${state.nextSeq}`);
        let sessionId = `${agent}-${seqRng.uuid("ac900000")}`;
        while (state.sessions[sessionId]) {
          sessionId = `${agent}-${seqRng.uuid("ac900000")}`;
        }
        const created = {
          sessionId,
          cwd,
          title: `Session ${agent}`,
          mode: "ask",
          model: `sim-${agent}-1`,
          updatedAt: nowIso(),
          messages: [],
        };
        state.sessions[sessionId] = created;
        return created;
      });
      store.acquireWriterLock(session.sessionId);
      activeSessions.add(session.sessionId);
      auditSimEvent({ agent, event: "session/new", sessionId: session.sessionId });
      replyOk(id, {
        sessionId: session.sessionId,
        configOptions: defaultConfigOptions(session.mode, session.model),
      });
      return;
    }

    case "session/load": {
      const { sessionId } = params;
      const state = store.read(EMPTY_STORE);
      const session = state.sessions[sessionId];
      if (!session) {
        const msgText =
          agent === "opencode" ? `session not found: ${sessionId}` : `Session introuvable : ${sessionId}`;
        replyErr(id, -32004, msgText);
        return;
      }
      if (!activeSessions.has(sessionId)) {
        store.acquireWriterLock(sessionId);
        activeSessions.add(sessionId);
      }
      auditSimEvent({ agent, event: "session/load", sessionId });
      // Replay history as ACP session/update notifications before responding
      for (const entry of session.messages.slice(-40)) {
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: entry.role === "user" ? "user_message_chunk" : "agent_message_chunk",
            messageId: entry.messageId,
            timestamp: entry.timestamp,
            content: { type: "text", text: entry.text },
          },
        });
      }
      replyOk(id, {
        sessionId,
        configOptions: defaultConfigOptions(session.mode, session.model),
      });
      return;
    }

    case "session/close": {
      const { sessionId } = params;
      const active = activePrompts.get(sessionId);
      if (active) active.controller.abort();
      if (activeSessions.has(sessionId)) {
        activeSessions.delete(sessionId);
        store.releaseWriterLock(sessionId);
      }
      auditSimEvent({ agent, event: "session/close", sessionId });
      replyOk(id, {});
      return;
    }

    case "session/list": {
      const state = store.read(EMPTY_STORE);
      const cwd = params.cwd ? canonical(params.cwd) : null;
      const list = Object.values(state.sessions)
        .filter((s) => !cwd || samePath(s.cwd, cwd))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .map((s) => ({
          sessionId: s.sessionId,
          title: s.title,
          updatedAt: s.updatedAt,
          cwd: s.cwd,
        }));
      replyOk(id, { sessions: list, nextCursor: null });
      return;
    }

    case "session/set_config_option": {
      const { sessionId, configId, value } = params;
      const updated = store.mutate(EMPTY_STORE, (state) => {
        const s = state.sessions[sessionId];
        if (!s) return null;
        if (configId === "mode") s.mode = String(value);
        if (configId === "model") s.model = String(value);
        s.updatedAt = nowIso();
        return s;
      });
      if (!updated) {
        replyErr(id, -32004, "Session introuvable.");
        return;
      }
      const configOptions = defaultConfigOptions(updated.mode, updated.model);
      notify("session/update", {
        sessionId,
        update: { sessionUpdate: "config_option_update", configOptions },
      });
      replyOk(id, { configOptions });
      return;
    }

    case "session/cancel": {
      const { sessionId } = params;
      const active = activePrompts.get(sessionId);
      if (active) {
        auditSimEvent({ agent, event: "session/cancel", sessionId, turnId: active.turnId });
        active.controller.abort();
      }
      return;
    }

    case "session/prompt": {
      await handlePrompt(id, params);
      return;
    }

    default: {
      replyErr(id, -32601, `Méthode ACP inconnue : ${method}`);
    }
  }
}

function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

async function handlePrompt(rpcId, params) {
  const sessionId = params.sessionId;
  const promptText = extractPromptText(params.prompt);
  const directive = parseSimDirective(promptText, envConfig);
  const turnId = directive.turnId || `${agent}-turn-${process.pid}-${++turnCounter}-${rng.int(1000, 9999)}`;

  if (directive.crash === "before_accept" || directive.dropConnection === "before_accept") {
    auditSimEvent({
      agent,
      event: "crash_before_accept",
      sessionId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    process.exit(Number(directive.exitCode) || 137);
  }

  if (directive.authError || envConfig.authExpired || process.env.SVLIGHT_SIM_AUTH_EXPIRED === "1") {
    auditSimEvent({
      agent,
      event: "auth_error",
      sessionId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    replyErr(rpcId, -32001, "Authentification requise", {
      details: "Session expirée (simulation endurance).",
    });
    return;
  }

  const state = store.read(EMPTY_STORE);
  const session = state.sessions[sessionId];
  if (!session) {
    replyErr(rpcId, -32004, `Session introuvable : ${sessionId}`);
    return;
  }

  if (activePrompts.has(sessionId)) {
    replyErr(rpcId, -32002, "Session occupée par un autre tour.");
    return;
  }

  const controller = new AbortController();
  activePrompts.set(sessionId, { controller, turnId });

  store.mutate(EMPTY_STORE, (s) => {
    const target = s.sessions[sessionId];
    if (!target) return;
    target.updatedAt = nowIso();
    target.messages.push({
      role: "user",
      messageId: `u-${turnId}`,
      timestamp: nowIso(),
      text: promptText,
    });
  });

  auditSimEvent({
    agent,
    event: "prompt_accepted",
    sessionId,
    turnId,
    messageId: directive.id,
    attemptId: directive.attemptId,
  });

  if (directive.crash === "after_accept" || directive.dropConnection === "after_accept") {
    auditSimEvent({
      agent,
      event: "crash_after_accept",
      sessionId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    process.exit(Number(directive.exitCode) || 137);
  }

  const { signal } = controller;
  let stopReason = "end_turn";
  let fullText = "";

  try {
    if (directive.initialDelayMs > 0) {
      await sleep(directive.initialDelayMs, signal);
    }

    if (directive.silentMs > 0) {
      auditSimEvent({ agent, event: "silent_phase_start", sessionId, turnId, messageId: directive.id });
      await sleep(directive.silentMs, signal);
    }

    if (directive.subagent) {
      emitSubagentUpdate(sessionId, directive.subagent);
    }

    if (directive.approval) {
      const approval = directive.approval;
      const options = [
        { kind: "allow_once", optionId: "allow_once", name: "Autoriser une fois" },
        { kind: "allow_always", optionId: "allow_always", name: "Toujours autoriser" },
        { kind: "reject_once", optionId: "reject_once", name: "Refuser" },
      ];
      auditSimEvent({ agent, event: "approval_requested", sessionId, turnId, messageId: directive.id });
      const decision = await sendPermissionRequest(
        {
          sessionId,
          toolCall: {
            title: approval.title || (approval.kind === "file" ? "Modifier un fichier" : "Exécuter une commande"),
            rawInput: approval.kind === "file"
              ? { path: approval.path || "README.md" }
              : { command: approval.command || "node --test" },
          },
          options,
        },
        signal
      );
      const outcome = decision?.outcome;
      if (!outcome || outcome.outcome === "cancelled") {
        stopReason = "cancelled";
        auditSimEvent({ agent, event: "approval_cancelled", sessionId, turnId, messageId: directive.id });
      } else if (outcome.optionId === "reject_once" || outcome.optionId === "reject_always") {
        fullText += "[APPROVAL_DECLINED] ";
        auditSimEvent({ agent, event: "approval_declined", sessionId, turnId, messageId: directive.id });
      } else {
        fullText += `[APPROVAL_${String(outcome.optionId).toUpperCase()}] `;
        auditSimEvent({ agent, event: "approval_allowed", sessionId, turnId, messageId: directive.id });
        notify("session/update", {
          sessionId,
          update: { sessionUpdate: "tool_call", title: approval.command || approval.path || "Outil simulé" },
        });
      }
    }

    if (stopReason === "end_turn" && directive.failError) {
      activePrompts.delete(sessionId);
      replyErr(rpcId, -32000, String(directive.failError));
      return;
    }

    if (stopReason === "end_turn") {
      if (directive.writeFile) {
        safeWriteWorkspaceFile(session.cwd, directive.writeFile);
        notify("session/update", {
          sessionId,
          update: { sessionUpdate: "tool_call", title: `Écriture ${directive.writeFile.path}` },
        });
      }

      const chunks = buildReplyChunks(directive, { agent, sessionId, turnId });
      const assistantMessageId = `a-${turnId}`;
      for (let i = 0; i < chunks.length; i++) {
        if (signal.aborted) {
          stopReason = "cancelled";
          break;
        }
        const piece = i === 0 && fullText ? `${fullText}${chunks[i]}` : chunks[i];
        if (i === 0) fullText = "";
        fullText += piece;
        notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: assistantMessageId,
            timestamp: nowIso(),
            content: { type: "text", text: piece },
          },
        });
        if (i === 0 && (directive.crash === "mid_stream" || directive.dropConnection === "mid_stream")) {
          auditSimEvent({
            agent,
            event: "crash_mid_stream",
            sessionId,
            turnId,
            messageId: directive.id,
            attemptId: directive.attemptId,
          });
          process.stdout.write("", () => process.exit(Number(directive.exitCode) || 137));
          return;
        }
        if (directive.chunkDelayMs > 0 && i < chunks.length - 1) {
          await sleep(directive.chunkDelayMs, signal);
        }
      }

      notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: Math.max(100, promptText.length + fullText.length),
          size: 200_000,
          cost: 0,
        },
      });
    }
  } catch (err) {
    if (err?.name === "AbortError" || signal.aborted) {
      stopReason = "cancelled";
    } else {
      activePrompts.delete(sessionId);
      replyErr(rpcId, -32000, err?.message || "Erreur ACP simulée.");
      return;
    }
  } finally {
    activePrompts.delete(sessionId);
  }

  if (fullText) {
    store.mutate(EMPTY_STORE, (s) => {
      const target = s.sessions[sessionId];
      if (!target) return;
      target.updatedAt = nowIso();
      target.messages.push({
        role: "assistant",
        messageId: `a-${turnId}`,
        timestamp: nowIso(),
        text: fullText,
      });
    });
  }

  auditSimEvent({
    agent,
    event: `prompt_${stopReason}`,
    sessionId,
    turnId,
    messageId: directive.id,
    attemptId: directive.attemptId,
  });

  replyOk(rpcId, { stopReason, turnId });

  if (directive.crash === "after_complete") {
    process.stdout.write("", () => process.exit(Number(directive.exitCode) || 137));
  }
}

function emitSubagentUpdate(rootSessionId, sub) {
  const childId = sub.id || `child-${turnCounter}`;
  if (agent === "claude") {
    notify("session/update", {
      sessionId: rootSessionId,
      update: {
        sessionUpdate: "subagent_update",
        sessionId: childId,
        title: sub.title || "Sous-agent simulé",
        description: sub.description || "Vérification déterministe",
        status: "completed",
      },
    });
  } else if (agent === "vibe") {
    notify("session/update", {
      sessionId: rootSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: childId,
        status: "completed",
        _meta: {
          effect_kind: "subagent",
          agent: sub.title || "explore",
          task: sub.description || "Lecture simulée",
          response: sub.text || "Terminé",
        },
      },
    });
  } else if (agent === "opencode") {
    notify("session/update", {
      sessionId: rootSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: sub.text || "Sortie sous-agent simulée" },
        _meta: {
          "opencode/child-session": { id: childId, title: sub.title || "Enfant simulé" },
        },
      },
    });
  }
}
}
