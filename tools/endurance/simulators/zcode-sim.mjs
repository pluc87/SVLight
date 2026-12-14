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
  process.stdout.write("zcode-sim 0.1.0-endurance\n");
  process.exit(0);
}

const envConfig = loadEnvConfig();
const rng = createRng(process.env.SVLIGHT_SIM_SEED || process.env.SIM_SEED || envConfig.seed || "zcode-sim");
const store = new PersistentStore("zcode", "zcode-sessions.json");
const EMPTY_STORE = { sessions: {} };

const subscribedSessions = new Set();
const activeTurns = new Map(); // sessionId -> { controller, turnId }
const pendingServerRequests = new Map();
let nextServerReqId = 30_000;
let turnCounter = 0;

const AVAILABLE_MODELS = [
  {
    ref: { providerId: "zai-sim", modelId: "glm-sim-5" },
    label: "GLM Sim 5 (Déterministe)",
    disabledReason: null,
  },
  {
    ref: { providerId: "zai-sim", modelId: "glm-sim-fast" },
    label: "GLM Sim Fast",
    disabledReason: null,
  },
];

function nowIso() {
  return new Date().toISOString();
}

function canonical(p) {
  return resolve(String(p || process.cwd()));
}

function samePath(a, b) {
  return canonical(a).replace(/\\/g, "/").toLowerCase() === canonical(b).replace(/\\/g, "/").toLowerCase();
}

function sessionSettings(s) {
  return {
    mode: { current: s.mode || "guarded" },
    model: {
      current: s.model || AVAILABLE_MODELS[0].ref,
      lastUsed: s.model || AVAILABLE_MODELS[0].ref,
      available: AVAILABLE_MODELS,
    },
    thoughtLevel: {
      enabled: true,
      current: s.thoughtLevel || "medium",
      defaultLevel: "medium",
      available: [
        { value: "low", label: "Faible" },
        { value: "medium", label: "Moyen" },
        { value: "high", label: "Élevé" },
      ],
    },
  };
}

function cleanup() {
  for (const sid of subscribedSessions) store.releaseWriterLock(sid);
  subscribedSessions.clear();
  for (const [, t] of activeTurns) t.controller.abort();
  activeTurns.clear();
  for (const [, p] of pendingServerRequests) p.reject(new Error("closed"));
  pendingServerRequests.clear();
}

process.on("exit", cleanup);

const transport = createJsonLineTransport(handleMessage, () => {
  cleanup();
  process.exit(0);
});

// Note: zcode_protocol.rs strips "jsonrpc" on outbound messages and expects plain {"id", "result"|"error"} or {"method", "params"}.
function replyOk(id, result) {
  transport.write({ id, result });
}

function replyErr(id, code, message) {
  transport.write({ id, error: { code, message } });
}

function emitSessionEvent(sessionId, type, payload) {
  transport.write({
    method: "session/event",
    params: { sessionId, type, payload },
  });
}

function sendServerRequest(method, params, signal) {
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
    transport.write({ id, method, params });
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
    case "runtime/capabilities": {
      auditSimEvent({ agent: "zcode", event: "runtime/capabilities" });
      replyOk(id, {
        sessionWorkspaceRouting: true,
        protocolVersion: 1,
        simulator: true,
      });
      return;
    }

    case "session/create": {
      const wsPath = params.workspace?.workspacePath || process.cwd();
      const session = store.mutate(EMPTY_STORE, (state) => {
        state.nextSeq = (state.nextSeq || 0) + 1;
        const seqRng = createRng(`${process.env.SVLIGHT_SIM_SEED || envConfig.seed || "zcode-sim"}:${store.dir}:session:${state.nextSeq}`);
        let sessionId = `zcode-${seqRng.uuid("2c0de000")}`;
        while (state.sessions[sessionId]) {
          sessionId = `zcode-${seqRng.uuid("2c0de000")}`;
        }
        const created = {
          sessionId,
          workspace: {
            workspacePath: wsPath,
            workspaceKey: params.workspace?.workspaceKey || `local:${wsPath}`,
          },
          title: "Session ZCode simulée",
          parentSessionId: null,
          mode: params.mode || "guarded",
          model: AVAILABLE_MODELS[0].ref,
          thoughtLevel: "medium",
          updatedAt: nowIso(),
          messages: [],
        };
        state.sessions[sessionId] = created;
        return created;
      });
      auditSimEvent({ agent: "zcode", event: "session/create", sessionId: session.sessionId });
      replyOk(id, {
        session: sessionView(session),
        settings: sessionSettings(session),
        messages: [],
      });
      return;
    }

    case "session/lifecycle/ensureReady": {
      const { sessionId } = params;
      const state = store.read(EMPTY_STORE);
      if (!state.sessions[sessionId]) {
        replyErr(id, -32004, `Session not found: ${sessionId}`);
        return;
      }
      replyOk(id, { ready: true, sessionId });
      return;
    }

    case "session/read": {
      const { sessionId, messageLimit = 40 } = params;
      const state = store.read(EMPTY_STORE);
      const session = state.sessions[sessionId];
      if (!session) {
        replyErr(id, -32004, `Session not found: ${sessionId}`);
        return;
      }
      replyOk(id, {
        session: sessionView(session),
        settings: sessionSettings(session),
        messages: session.messages.slice(-messageLimit),
      });
      return;
    }

    case "session/list": {
      const state = store.read(EMPTY_STORE);
      const wsPath = params.workspace?.workspacePath;
      const limit = Math.max(1, Math.min(200, Number(params.limit) || 80));
      const sessions = Object.values(state.sessions)
        .filter((s) => !wsPath || samePath(s.workspace.workspacePath, wsPath))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, limit)
        .map((s) => ({
          sessionId: s.sessionId,
          title: s.title,
          updatedAt: s.updatedAt,
          parentSessionId: s.parentSessionId,
        }));
      replyOk(id, { sessions });
      return;
    }

    case "session/subscribe": {
      const { sessionId } = params;
      if (sessionId) {
        store.acquireWriterLock(sessionId);
        subscribedSessions.add(sessionId);
      }
      auditSimEvent({ agent: "zcode", event: "session/subscribe", sessionId });
      replyOk(id, { subscribed: true, sessionId });
      return;
    }

    case "session/close": {
      const { sessionId } = params;
      const active = activeTurns.get(sessionId);
      if (active) active.controller.abort();
      if (subscribedSessions.has(sessionId)) {
        subscribedSessions.delete(sessionId);
        store.releaseWriterLock(sessionId);
      }
      auditSimEvent({ agent: "zcode", event: "session/close", sessionId });
      replyOk(id, {});
      return;
    }

    case "session/setMode": {
      const { sessionId, mode } = params;
      store.mutate(EMPTY_STORE, (state) => {
        if (state.sessions[sessionId]) {
          state.sessions[sessionId].mode = String(mode);
          state.sessions[sessionId].updatedAt = nowIso();
        }
      });
      replyOk(id, { mode });
      return;
    }

    case "session/setModel": {
      const { sessionId, model } = params;
      store.mutate(EMPTY_STORE, (state) => {
        if (state.sessions[sessionId]) {
          state.sessions[sessionId].model = model;
          state.sessions[sessionId].updatedAt = nowIso();
        }
      });
      replyOk(id, { model });
      return;
    }

    case "session/setThoughtLevel": {
      const { sessionId, thoughtLevel } = params;
      store.mutate(EMPTY_STORE, (state) => {
        if (state.sessions[sessionId]) {
          state.sessions[sessionId].thoughtLevel = String(thoughtLevel);
          state.sessions[sessionId].updatedAt = nowIso();
        }
      });
      replyOk(id, { thoughtLevel });
      return;
    }

    case "session/stop": {
      const { sessionId } = params;
      const active = activeTurns.get(sessionId);
      if (active) {
        auditSimEvent({ agent: "zcode", event: "session/stop", sessionId, turnId: active.turnId });
        active.controller.abort();
      }
      replyOk(id, { stopped: true });
      return;
    }

    case "session/send": {
      await handleSend(id, params);
      return;
    }

    default: {
      replyErr(id, -32601, `Méthode ZCode inconnue : ${method}`);
    }
  }
}

function sessionView(s) {
  return {
    sessionId: s.sessionId,
    workspace: s.workspace,
    title: s.title,
    parentSessionId: s.parentSessionId,
    updatedAt: s.updatedAt,
  };
}

async function handleSend(rpcId, params) {
  const sessionId = params.sessionId;
  const content = String(params.content ?? "");
  const directive = parseSimDirective(content, envConfig);
  const turnId = directive.turnId || `zcode-turn-${process.pid}-${++turnCounter}-${rng.int(1000, 9999)}`;

  if (directive.crash === "before_accept" || directive.dropConnection === "before_accept") {
    auditSimEvent({
      agent: "zcode",
      event: "crash_before_accept",
      sessionId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    process.exit(Number(directive.exitCode) || 137);
  }

  const state = store.read(EMPTY_STORE);
  const session = state.sessions[sessionId];
  if (!session) {
    replyErr(rpcId, -32004, `Session not found: ${sessionId}`);
    return;
  }

  if (activeTurns.has(sessionId)) {
    replyErr(rpcId, -32002, "Tour déjà actif pour cette session ZCode.");
    return;
  }

  const controller = new AbortController();
  activeTurns.set(sessionId, { controller, turnId });

  store.mutate(EMPTY_STORE, (s) => {
    const target = s.sessions[sessionId];
    if (!target) return;
    target.updatedAt = nowIso();
    target.messages.push({
      info: {
        role: "user",
        messageId: `u-${turnId}`,
        createdAt: nowIso(),
        synthetic: false,
      },
      parts: [{ type: "text", text: content }],
    });
  });

  auditSimEvent({
    agent: "zcode",
    event: "session/send_accepted",
    sessionId,
    turnId,
    messageId: directive.id,
    attemptId: directive.attemptId,
  });

  replyOk(rpcId, { accepted: true, sessionId, turnId });

  if (directive.crash === "after_accept" || directive.dropConnection === "after_accept") {
    auditSimEvent({
      agent: "zcode",
      event: "crash_after_accept",
      sessionId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    process.stdout.write("", () => process.exit(Number(directive.exitCode) || 137));
    return;
  }

  runZCodeTurn(sessionId, turnId, session.workspace.workspacePath, directive, controller).catch(() => {
    // Handled inside runZCodeTurn
  });
}

async function runZCodeTurn(sessionId, turnId, workspacePath, directive, controller) {
  const { signal } = controller;
  let fullText = "";
  let cancelled = false;

  try {
    if (directive.authError || envConfig.authExpired || process.env.SVLIGHT_SIM_AUTH_EXPIRED === "1") {
      auditSimEvent({
        agent: "zcode",
        event: "auth_error",
        sessionId,
        turnId,
        messageId: directive.id,
        attemptId: directive.attemptId,
      });
      auditSimEvent({
        agent: "zcode",
        event: "turn.failed",
        sessionId,
        turnId,
        messageId: directive.id,
        attemptId: directive.attemptId,
        code: "project_token_login_required",
      });
      emitSessionEvent(sessionId, "turn.failed", {
        turnId,
        error: { message: "project_token_login_required" },
      });
      return;
    }

    // Exercise runtime preferences handshake if requested
    if (directive.requestRuntimePrefs) {
      await sendServerRequest("session/requestRuntimePreferences", { sessionId }, signal);
      await sendServerRequest("session/readReplyLanguage", { sessionId }, signal);
    }

    if (directive.initialDelayMs > 0) {
      await sleep(directive.initialDelayMs, signal);
    }

    if (directive.silentMs > 0) {
      auditSimEvent({ agent: "zcode", event: "silent_phase_start", sessionId, turnId, messageId: directive.id });
      await sleep(directive.silentMs, signal);
    }

    if (directive.approval) {
      const approval = directive.approval;
      auditSimEvent({ agent: "zcode", event: "approval_requested", sessionId, turnId, messageId: directive.id });
      const res = await sendServerRequest(
        "interaction/requestPermission",
        {
          sessionId,
          toolName: approval.title || (approval.kind === "file" ? "Write" : "Bash"),
          input: approval.kind === "file"
            ? { path: approval.path || "README.md" }
            : { command: approval.command || "node --test" },
          options: [
            {
              label: "Autoriser",
              response: { decision: "allow", permissionUpdates: null, modifiedInput: null },
            },
            {
              label: "Refuser",
              response: { decision: "deny", permissionUpdates: null, modifiedInput: null },
            },
          ],
        },
        signal
      );
      const decision = res?.decision || "deny";
      auditSimEvent({ agent: "zcode", event: `approval_${decision}`, sessionId, turnId, messageId: directive.id });
      if (decision === "allow") {
        fullText += "[APPROVAL_ALLOW] ";
        emitSessionEvent(sessionId, "tool.updated", {
          kind: "scheduled",
          toolName: approval.title || "Bash",
        });
      } else {
        fullText += "[APPROVAL_DENY] ";
      }
    }

    if (directive.failError) {
      emitSessionEvent(sessionId, "turn.failed", {
        turnId,
        error: { message: String(directive.failError) },
      });
      return;
    }

    if (directive.writeFile) {
      safeWriteWorkspaceFile(workspacePath, directive.writeFile);
      emitSessionEvent(sessionId, "tool.updated", {
        kind: "scheduled",
        toolName: `Write:${directive.writeFile.path}`,
      });
    }

    const chunks = buildReplyChunks(directive, { agent: "zcode", sessionId, turnId });
    const assistantMessageId = `a-${turnId}`;
    for (let i = 0; i < chunks.length; i++) {
      if (signal.aborted) {
        cancelled = true;
        break;
      }
      const delta = i === 0 && fullText ? `${fullText}${chunks[i]}` : chunks[i];
      if (i === 0) fullText = "";
      fullText += delta;
      emitSessionEvent(sessionId, "model.streaming", {
        kind: "text_delta",
        turnId,
        assistantMessageId,
        delta,
        timestamp: nowIso(),
      });
      if (i === 0 && (directive.crash === "mid_stream" || directive.dropConnection === "mid_stream")) {
        auditSimEvent({
          agent: "zcode",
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
  } catch (err) {
    if (err?.name === "AbortError" || signal.aborted) {
      cancelled = true;
    } else {
      emitSessionEvent(sessionId, "turn.failed", {
        turnId,
        error: { message: err?.message || "Erreur ZCode simulée" },
      });
      activeTurns.delete(sessionId);
      return;
    }
  } finally {
    activeTurns.delete(sessionId);
  }

  if (fullText) {
    store.mutate(EMPTY_STORE, (s) => {
      const target = s.sessions[sessionId];
      if (!target) return;
      target.updatedAt = nowIso();
      target.messages.push({
        info: {
          role: "assistant",
          messageId: `a-${turnId}`,
          createdAt: nowIso(),
          synthetic: false,
        },
        parts: [{ type: "text", text: fullText }],
      });
    });
  }

  const resultType = cancelled ? "cancelled" : "success";
  emitSessionEvent(sessionId, "turn.completed", {
    turnId,
    resultType,
    response: fullText,
  });

  auditSimEvent({
    agent: "zcode",
    event: `turn.${resultType}`,
    sessionId,
    turnId,
    messageId: directive.id,
    attemptId: directive.attemptId,
  });

  if (directive.crash === "after_complete") {
    process.stdout.write("", () => process.exit(Number(directive.exitCode) || 137));
  }
}
