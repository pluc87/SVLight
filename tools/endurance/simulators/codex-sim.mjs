#!/usr/bin/env node
import { appendFileSync } from "node:fs";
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
  process.stdout.write("codex-sim 0.1.0-endurance\n");
  process.exit(0);
}

const envConfig = loadEnvConfig();
const effectiveSeed = process.env.SVLIGHT_SIM_SEED || process.env.SIM_SEED || envConfig.seed || "codex-sim";
const rng = createRng(effectiveSeed);
const simLogPath = process.env.SIM_LOG || "";
const store = new PersistentStore("codex", "codex-threads.json");
const EMPTY_STORE = { threads: {} };

function writeSimLog(entry) {
  if (!simLogPath) return;
  try {
    appendFileSync(simLogPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Convention JSONL commune compatible avec tools/bench/sim-codex.mjs
  }
}

const activeWriters = new Set();
const activeTurns = new Map(); // threadId -> { turnId, controller, steered: [] }
const pendingServerRequests = new Map(); // reqId -> { resolve, reject }
let nextServerReqId = 10_000;
let turnCounter = 0;

function canonical(p) {
  return resolve(String(p || process.cwd()));
}

function samePath(a, b) {
  const na = canonical(a).replace(/\\/g, "/").toLowerCase();
  const nb = canonical(b).replace(/\\/g, "/").toLowerCase();
  return na === nb;
}

function nowIso() {
  return new Date().toISOString();
}

function cleanupLocks() {
  for (const threadId of activeWriters) {
    store.releaseWriterLock(threadId);
  }
  activeWriters.clear();
  for (const [, entry] of activeTurns) {
    entry.controller.abort();
  }
  activeTurns.clear();
  for (const [, pending] of pendingServerRequests) {
    pending.reject(new Error("closed"));
  }
  pendingServerRequests.clear();
}

process.on("exit", cleanupLocks);

const transport = createJsonLineTransport(handleMessage, () => {
  cleanupLocks();
  process.exit(0);
});

function replyOk(id, result) {
  transport.write({ id, result });
}

function replyErr(id, code, message) {
  transport.write({ id, error: { code, message } });
}

function notify(method, params) {
  transport.write({ method, params });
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
        resolvePromise({ requestId: id, result: val });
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
  // Response to a server request (e.g. approval)
  if (!msg.method && msg.id !== undefined) {
    const key = pendingServerRequests.has(msg.id) ? msg.id : Number(msg.id);
    const pending = pendingServerRequests.get(key);
    if (pending) {
      pendingServerRequests.delete(key);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || "Erreur serveur"));
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === "initialized") {
    auditSimEvent({ agent: "codex", event: "initialized" });
    return;
  }

  switch (method) {
    case "initialize": {
      auditSimEvent({ agent: "codex", event: "initialize" });
      replyOk(id, {
        serverInfo: { name: "codex-sim", version: "0.1.0-endurance" },
        capabilities: { streaming: true, approvals: true, steer: true },
      });
      return;
    }

    case "account/read": {
      if (envConfig.authExpired || process.env.SVLIGHT_SIM_AUTH_EXPIRED === "1") {
        replyOk(id, { account: null });
      } else {
        replyOk(id, {
          account: {
            email: "sim-codex@endurance.local",
            type: "chatgpt",
          },
        });
      }
      return;
    }

    case "account/rateLimits/read": {
      replyOk(id, {
        rateLimits: { requestsRemaining: 9999, resetAt: nowIso() },
        rateLimitsByLimitId: {},
      });
      return;
    }

    case "model/list": {
      replyOk(id, {
        data: [
          {
            id: "sim-codex-5",
            name: "Sim Codex 5 (Déterministe)",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: ["low", "medium", "high"],
          },
          {
            id: "sim-codex-mini",
            name: "Sim Codex Mini (Déterministe)",
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: ["low", "medium"],
          },
        ],
        nextCursor: null,
      });
      return;
    }

    case "thread/start": {
      const cwd = canonical(params.cwd || process.cwd());
      const model = typeof params.model === "string" && params.model ? params.model : "sim-codex-5";
      const ephemeral = params.ephemeral === true;
      let thread;
      if (ephemeral) {
        const threadId = rng.uuid(`e9${(process.pid % 0xffffff).toString(16).padStart(6, "0")}`);
        thread = {
          id: threadId,
          cwd,
          model,
          name: "",
          preview: "",
          archived: false,
          ephemeral: true,
          sourceKind: "appServer",
          updatedAt: nowIso(),
          turns: [],
        };
      } else {
        thread = store.mutate(EMPTY_STORE, (state) => {
          state.nextSeq = (state.nextSeq || 0) + 1;
          const seqRng = createRng(`${process.env.SVLIGHT_SIM_SEED || envConfig.seed || "codex-sim"}:${store.dir}:thread:${state.nextSeq}`);
          let threadId = seqRng.uuid("c0de0000");
          while (state.threads[threadId]) {
            threadId = seqRng.uuid("c0de0000");
          }
          const created = {
            id: threadId,
            cwd,
            model,
            name: "",
            preview: "",
            archived: false,
            ephemeral: false,
            sourceKind: "appServer",
            updatedAt: nowIso(),
            turns: [],
          };
          state.threads[threadId] = created;
          return created;
        });
        store.acquireWriterLock(thread.id);
        activeWriters.add(thread.id);
      }
      auditSimEvent({ agent: "codex", event: "thread/start", sessionId: thread.id });
      replyOk(id, { thread: threadSummary(thread) });
      return;
    }

    case "thread/name/set": {
      const { threadId, name } = params;
      store.mutate(EMPTY_STORE, (state) => {
        if (state.threads[threadId]) {
          state.threads[threadId].name = String(name ?? "");
          state.threads[threadId].updatedAt = nowIso();
        }
      });
      replyOk(id, {});
      return;
    }

    case "thread/read": {
      const { threadId, includeTurns } = params;
      const state = store.read(EMPTY_STORE);
      const thread = state.threads[threadId];
      if (!thread) {
        replyErr(id, -32004, `Thread not found: ${threadId}`);
        return;
      }
      const view = threadSummary(thread);
      if (includeTurns) view.turns = thread.turns;
      replyOk(id, { thread: view });
      return;
    }

    case "thread/resume": {
      const { threadId } = params;
      const state = store.read(EMPTY_STORE);
      const thread = state.threads[threadId];
      if (!thread) {
        replyErr(id, -32004, `Thread not found: ${threadId}`);
        return;
      }
      if (!activeWriters.has(threadId)) {
        if (!store.acquireWriterLock(threadId)) {
          replyErr(id, -32009, "Thread already has an active writer");
          return;
        }
        activeWriters.add(threadId);
      }
      auditSimEvent({ agent: "codex", event: "thread/resume", sessionId: threadId });
      replyOk(id, { model: thread.model, thread: threadSummary(thread) });
      return;
    }

    case "thread/unarchive": {
      const { threadId } = params;
      store.mutate(EMPTY_STORE, (state) => {
        if (state.threads[threadId]) state.threads[threadId].archived = false;
      });
      replyOk(id, {});
      return;
    }

    case "thread/unsubscribe": {
      const { threadId } = params;
      if (threadId && activeWriters.has(threadId)) {
        activeWriters.delete(threadId);
        store.releaseWriterLock(threadId);
      }
      auditSimEvent({ agent: "codex", event: "thread/unsubscribe", sessionId: threadId });
      replyOk(id, {});
      return;
    }

    case "thread/list": {
      const state = store.read(EMPTY_STORE);
      const cwd = params.cwd ? canonical(params.cwd) : null;
      const archived = params.archived === true;
      const search = String(params.searchTerm || "").toLowerCase();
      const limit = Math.max(1, Math.min(100, Number(params.limit) || 25));
      const offset = Number(params.cursor) || 0;
      let list = Object.values(state.threads).filter((t) => {
        if (t.ephemeral) return false;
        if (cwd && !samePath(t.cwd, cwd)) return false;
        if (Boolean(t.archived) !== archived) return false;
        if (search) {
          const hay = `${t.id} ${t.name} ${t.preview}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      });
      list.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      const page = list.slice(offset, offset + limit).map(threadSummary);
      const nextCursor = offset + limit < list.length ? String(offset + limit) : null;
      replyOk(id, { data: page, nextCursor });
      return;
    }

    case "thread/turns/list": {
      const { threadId, itemsView = "summary", limit = 8, cursor } = params;
      const state = store.read(EMPTY_STORE);
      const thread = state.threads[threadId];
      if (!thread) {
        replyErr(id, -32004, `Thread not found: ${threadId}`);
        return;
      }
      // Codex returns newest-first; codex.rs reverses the page.
      const reversed = [...thread.turns].reverse();
      const offset = Number(cursor) || 0;
      const pageSize = Math.max(1, Math.min(50, Number(limit) || 8));
      const slice = reversed.slice(offset, offset + pageSize).map((turn) => {
        if (itemsView === "notLoaded") {
          return {
            id: turn.id,
            startedAt: turn.startedAt,
            completedAt: turn.completedAt,
            status: turn.status,
            items: turn.items.map((item) =>
              item.type === "userMessage"
                ? item
                : { ...item, text: typeof item.text === "string" ? item.text.slice(0, 256) : item.text }
            ),
          };
        }
        return turn;
      });
      const nextCursor = offset + pageSize < reversed.length ? String(offset + pageSize) : null;
      replyOk(id, { data: slice, nextCursor });
      return;
    }

    case "thread/compact/start": {
      const { threadId } = params;
      const turnId = `turn-compact-${++turnCounter}`;
      replyOk(id, { turn: { id: turnId } });
      notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
      notify("item/completed", {
        threadId,
        turnId,
        item: { id: `compact-${turnCounter}`, type: "contextCompaction" },
      });
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
      return;
    }

    case "turn/start": {
      await handleTurnStart(id, params);
      return;
    }

    case "turn/steer": {
      const { threadId, expectedTurnId, input } = params;
      const active = activeTurns.get(threadId);
      if (!active || active.turnId !== expectedTurnId) {
        replyErr(id, -32002, "Ce tour Codex est terminé.");
        return;
      }
      const text = extractInputText(input);
      active.steered.push(text);
      auditSimEvent({ agent: "codex", event: "turn/steer", sessionId: threadId, turnId: expectedTurnId });
      replyOk(id, { accepted: true, turnId: expectedTurnId });
      return;
    }

    case "turn/interrupt": {
      const { threadId, turnId } = params;
      const active = activeTurns.get(threadId);
      if (active && (!turnId || active.turnId === turnId)) {
        active.controller.abort();
      }
      auditSimEvent({ agent: "codex", event: "turn/interrupt", sessionId: threadId, turnId });
      replyOk(id, {});
      return;
    }

    default: {
      replyErr(id, -32601, `Méthode inconnue : ${method}`);
    }
  }
}

function threadSummary(t) {
  return {
    id: t.id,
    cwd: t.cwd,
    model: t.model,
    name: t.name,
    preview: t.preview,
    archived: Boolean(t.archived),
    updatedAt: t.updatedAt,
  };
}

function extractInputText(input) {
  if (!Array.isArray(input)) return "";
  return input
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

async function handleTurnStart(rpcId, params) {
  const threadId = params.threadId;
  const cwd = canonical(params.cwd || process.cwd());
  const promptText = extractInputText(params.input);
  const directive = parseSimDirective(promptText, envConfig);
  const turnId = directive.turnId || `codex-turn-${process.pid}-${++turnCounter}-${rng.int(1000, 9999)}`;

  if (directive.crash === "before_accept" || directive.dropConnection === "before_accept") {
    auditSimEvent({
      agent: "codex",
      event: "crash_before_accept",
      sessionId: threadId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    process.exit(Number(directive.exitCode) || 137);
  }

  if (directive.authError || envConfig.authExpired || process.env.SVLIGHT_SIM_AUTH_EXPIRED === "1") {
    auditSimEvent({
      agent: "codex",
      event: "auth_error",
      sessionId: threadId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    replyErr(rpcId, -32001, "Connexion Codex requise (session expirée simulée).");
    return;
  }

  if (activeTurns.has(threadId)) {
    replyErr(rpcId, -32002, "Un tour est déjà en cours sur ce fil.");
    return;
  }

  const startedAt = nowIso();
  const userItem = {
    id: `user-${turnId}`,
    type: "userMessage",
    createdAt: startedAt,
    content: Array.isArray(params.input) ? params.input : [{ type: "text", text: promptText }],
  };

  // Persist user message immediately upon turn acceptance so history reconciliation works after crash.
  store.mutate(EMPTY_STORE, (state) => {
    const thread = state.threads[threadId];
    if (thread) {
      thread.preview = thread.preview || promptText.slice(0, 120);
      thread.updatedAt = startedAt;
      thread.turns.push({
        id: turnId,
        startedAt,
        completedAt: null,
        status: "inProgress",
        items: [userItem],
      });
    }
  });

  const controller = new AbortController();
  const activeEntry = { turnId, controller, steered: [] };
  activeTurns.set(threadId, activeEntry);

  auditSimEvent({
    agent: "codex",
    event: "turn/accepted",
    sessionId: threadId,
    turnId,
    messageId: directive.id,
    attemptId: directive.attemptId,
  });

  const startedAtMs = Date.now();
  writeSimLog({ event: "turn/start", turn: turnId, thread: threadId, at: startedAtMs });
  replyOk(rpcId, { turn: { id: turnId } });
  notify("turn/started", {
    threadId,
    turn: { id: turnId, status: "inProgress", items: [] },
  });

  if (directive.crash === "after_accept" || directive.dropConnection === "after_accept") {
    auditSimEvent({
      agent: "codex",
      event: "crash_after_accept",
      sessionId: threadId,
      turnId,
      messageId: directive.id,
      attemptId: directive.attemptId,
    });
    // Flush stdout before abrupt exit
    process.stdout.write("", () => process.exit(Number(directive.exitCode) || 137));
    return;
  }

  runTurnAsync(threadId, turnId, cwd, params, directive, activeEntry, startedAtMs).catch(() => {
    // Handled inside runTurnAsync
  });
}

async function runTurnAsync(threadId, turnId, cwd, params, directive, activeEntry, startedAtMs = Date.now()) {
  const { signal } = activeEntry.controller;
  const itemId = `agent-${turnId}`;
  let status = "completed";
  let failureMessage = null;
  let fullText = "";

  try {
    if (directive.initialDelayMs > 0) {
      await sleep(directive.initialDelayMs, signal);
    }

    if (directive.silentMs > 0) {
      auditSimEvent({
        agent: "codex",
        event: "silent_phase_start",
        sessionId: threadId,
        turnId,
        messageId: directive.id,
      });
      await sleep(directive.silentMs, signal);
    }

    if (directive.reasoning) {
      notify("item/completed", {
        threadId,
        turnId,
        item: {
          id: `reason-${turnId}`,
          type: "reasoning",
          summary: [String(directive.reasoning)],
        },
      });
    }

    if (directive.approval) {
      const approval = directive.approval;
      const isFile = approval.kind === "file";
      const method = isFile
        ? "item/fileChange/requestApproval"
        : "item/commandExecution/requestApproval";
      const reqParams = {
        threadId,
        turnId,
        itemId: `approval-${turnId}`,
        ...(isFile
          ? { path: approval.path || "README.md", reason: approval.reason || "Modification simulée" }
          : { command: approval.command || "node --test", cwd }),
      };
      if (approval.networkContext) {
        reqParams.networkApprovalContext = { host: "example.invalid" };
      }
      if (Array.isArray(approval.availableDecisions)) {
        reqParams.availableDecisions = approval.availableDecisions;
      }
      auditSimEvent({
        agent: "codex",
        event: "approval_requested",
        sessionId: threadId,
        turnId,
        messageId: directive.id,
      });
      const { requestId, result } = await sendServerRequest(method, reqParams, signal);
      const decision = result?.decision || "decline";
      notify("serverRequest/resolved", { threadId, requestId });
      auditSimEvent({
        agent: "codex",
        event: `approval_${decision}`,
        sessionId: threadId,
        turnId,
        messageId: directive.id,
      });
      if (decision === "cancel") {
        status = "interrupted";
      } else if (decision === "decline") {
        fullText += `[APPROVAL_DECLINED] `;
      } else {
        fullText += `[APPROVAL_${decision.toUpperCase()}] `;
        if (!isFile) {
          notify("item/completed", {
            threadId,
            turnId,
            item: {
              id: `cmd-${turnId}`,
              type: "commandExecution",
              command: reqParams.command,
              aggregatedOutput: "ok (simulated)",
            },
          });
        }
      }
    }

    if (status === "completed" && directive.failError) {
      status = "failed";
      failureMessage = String(directive.failError);
    }

    if (status === "completed") {
      if (directive.writeFile) {
        const rel = safeWriteWorkspaceFile(cwd, directive.writeFile);
        notify("item/completed", {
          threadId,
          turnId,
          item: {
            id: `file-${turnId}`,
            type: "fileChange",
            changes: [{ path: rel }],
          },
        });
        notify("turn/diff/updated", {
          threadId,
          turnId,
          diff: `--- a/${rel}\n+++ b/${rel}\n@@ -1 +1 @@\n+${String(directive.writeFile.content ?? "").slice(0, 120)}\n`,
        });
      }

      const chunks = params.outputSchema
        ? [JSON.stringify({ text: `Réponse éditeur ${directive.id} [ENDURANCE_ACK id=${directive.id}]` })]
        : buildReplyChunks(directive, { agent: "codex", sessionId: threadId, turnId });

      for (let i = 0; i < chunks.length; i++) {
        if (signal.aborted) {
          status = "interrupted";
          break;
        }
        const delta = i === 0 && fullText ? `${fullText}${chunks[i]}` : chunks[i];
        if (i === 0) fullText = "";
        fullText += delta;
        notify("item/agentMessage/delta", {
          threadId,
          turnId,
          itemId,
          delta,
        });
        if (i === 0 && (directive.crash === "mid_stream" || directive.dropConnection === "mid_stream")) {
          auditSimEvent({
            agent: "codex",
            event: "crash_mid_stream",
            sessionId: threadId,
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

      if (activeEntry.steered.length > 0) {
        const steeredSuffix = `\n[STEERED:${activeEntry.steered.length}]`;
        fullText += steeredSuffix;
        notify("item/agentMessage/delta", {
          threadId,
          turnId,
          itemId,
          delta: steeredSuffix,
        });
      }

      if (status === "completed") {
        notify("item/completed", {
          threadId,
          turnId,
          item: {
            id: itemId,
            type: "agentMessage",
            text: fullText,
          },
        });
      }
    }
  } catch (err) {
    if (err?.name === "AbortError" || signal.aborted) {
      status = "interrupted";
    } else {
      status = "failed";
      failureMessage = err?.message || "Erreur simulée";
    }
  } finally {
    activeTurns.delete(threadId);
  }

  const completedAt = nowIso();
  store.mutate(EMPTY_STORE, (state) => {
    const thread = state.threads[threadId];
    if (!thread) return;
    thread.updatedAt = completedAt;
    const turn = thread.turns.find((t) => t.id === turnId);
    if (turn) {
      turn.completedAt = completedAt;
      turn.status = status;
      if (fullText) {
        const storedText =
          directive.oversizedHistoryBytes > 0
            ? fullText + "x".repeat(directive.oversizedHistoryBytes)
            : fullText;
        turn.items.push({
          id: itemId,
          type: "agentMessage",
          createdAt: completedAt,
          text: storedText,
        });
      }
    }
  });

  const turnPayload = { id: turnId, status, items: [] };
  if (failureMessage) turnPayload.error = { message: failureMessage };
  notify("turn/completed", { threadId, turn: turnPayload });
  writeSimLog({
    event: "turn/completed",
    turn: turnId,
    thread: threadId,
    status,
    ms: Date.now() - startedAtMs,
  });

  auditSimEvent({
    agent: "codex",
    event: `turn/${status}`,
    sessionId: threadId,
    turnId,
    messageId: directive.id,
    attemptId: directive.attemptId,
  });

  if (directive.crash === "after_complete") {
    process.stdout.write("", () => process.exit(Number(directive.exitCode) || 137));
  }
}
