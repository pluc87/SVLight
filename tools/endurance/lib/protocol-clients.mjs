import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { SIMULATORS_DIR } from "./sandbox.mjs";

export const WINDOW_SLOT_LIMIT = 10;

export class AgentSlotPool {
  constructor(limit = WINDOW_SLOT_LIMIT) {
    this.limit = limit;
    this.active = 0;
  }

  reserve() {
    if (this.active >= this.limit) {
      throw new Error(
        `Cette fenêtre a atteint la limite de ${this.limit} agents. Ferme un fil pour libérer une place.`
      );
    }
    this.active++;
    let released = false;
    return {
      release: () => {
        if (!released) {
          released = true;
          this.active--;
        }
      },
    };
  }
}

export function linkedMessageMarker(messageId, attemptId) {
  return `Suivi SVLight · message ${messageId} · tentative ${attemptId}`;
}

export function extractEnduranceAcks(text) {
  const results = [];
  const re = /\[ENDURANCE_ACK id=([^\s\]]+)(?: attempt=([^\s\]]+))?(?: turn=([^\s\]]+))?(?: agent=([^\s\]]+))?(?: session=([^\s\]]+))?\]/g;
  let match;
  while ((match = re.exec(String(text || ""))) !== null) {
    results.push({
      id: match[1],
      attemptId: match[2] || null,
      turnId: match[3] || null,
      agent: match[4] || null,
      sessionId: match[5] || null,
    });
  }
  return results;
}

function simulatorInvocation(agent) {
  switch (agent) {
    case "codex":
      return { script: join(SIMULATORS_DIR, "codex-sim.mjs"), args: ["app-server"], env: {} };
    case "claude":
      return { script: join(SIMULATORS_DIR, "acp-sim.mjs"), args: ["--agent", "claude"], env: { SVLIGHT_SIM_AGENT: "claude" } };
    case "vibe":
      return { script: join(SIMULATORS_DIR, "acp-sim.mjs"), args: ["--agent", "vibe"], env: { SVLIGHT_SIM_AGENT: "vibe" } };
    case "opencode":
      return { script: join(SIMULATORS_DIR, "acp-sim.mjs"), args: ["acp", "--agent", "opencode"], env: { SVLIGHT_SIM_AGENT: "opencode" } };
    case "zcode":
      return { script: join(SIMULATORS_DIR, "zcode-sim.mjs"), args: ["app-server", "--stdio"], env: { ZCODE_SVLIGHT_STANDALONE: "1" } };
    default:
      throw new Error(`Agent simulé inconnu : ${agent}`);
  }
}

class JsonRpcProcess {
  constructor({ agent, cwd, env, jsonrpc = false, slot = null, onPid = null, onNotification = null, onServerRequest = null, onExit = null }) {
    this.agent = agent;
    this.jsonrpc = jsonrpc;
    this.slot = slot;
    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.onExit = onExit;
    this.seq = 0;
    this.pending = new Map();
    this.alive = true;
    this.exitCode = null;
    this.exitedAt = null;
    this.stderr = "";

    const spec = simulatorInvocation(agent);
    this.child = spawn(process.execPath, [spec.script, ...spec.args], {
      cwd,
      env: { ...env, ...spec.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.pid = this.child.pid;
    onPid?.(this.pid, agent);

    this.exitPromise = new Promise((resolve) => {
      this.child.on("exit", (code, signal) => {
        this.alive = false;
        this.exitCode = code;
        this.exitedAt = Date.now();
        this.slot?.release();
        const err = new Error(`Processus ${agent} arrêté (code=${code}, signal=${signal}).`);
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(err);
        }
        this.pending.clear();
        this.onExit?.(code, signal);
        resolve({ code, signal });
      });
    });

    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });

    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg.method && msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            const detail = msg.error?.data?.details ? ` · ${msg.error.data.details}` : "";
            entry.reject(new Error(`${msg.error.message || "Erreur RPC"}${detail}`));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }
      if (msg.method && msg.id !== undefined) {
        this.onServerRequest?.(msg);
        return;
      }
      if (msg.method) {
        this.onNotification?.(msg);
      }
    });
  }

  writeRaw(payload) {
    if (!this.alive || this.child.stdin.destroyed) {
      throw new Error(`Canal ${this.agent} fermé.`);
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  rpc(method, params, timeoutMs = 20_000) {
    if (!this.alive) return Promise.reject(new Error(`Processus ${this.agent} déjà arrêté.`));
    const id = ++this.seq;
    const envelope = this.jsonrpc
      ? { jsonrpc: "2.0", id, method, params }
      : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`Délai dépassé (${this.agent}:${method}).`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeRaw(envelope);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    const envelope = this.jsonrpc
      ? { jsonrpc: "2.0", method, params }
      : params !== undefined
        ? { method, params }
        : { method };
    this.writeRaw(envelope);
  }

  async close() {
    if (!this.alive) return this.exitPromise;
    try {
      this.child.stdin.end();
    } catch {
      // Ignore already closed stdin
    }
    const timer = setTimeout(() => {
      if (this.alive) {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }
    }, 2000);
    const result = await this.exitPromise;
    clearTimeout(timer);
    return result;
  }

  async killAbrupt() {
    if (!this.alive) return this.exitPromise;
    try {
      this.child.kill("SIGKILL");
    } catch {
      // Ignore
    }
    return this.exitPromise;
  }
}

export class SimulatedAgentClient {
  constructor({ agent, cwd, env, slotPool = null, onPid = null, approvalHandler = null, onDisconnect = null }) {
    this.agent = agent;
    this.cwd = cwd;
    this.env = env;
    this.slotPool = slotPool;
    this.onPid = onPid;
    this.approvalHandler = approvalHandler;
    this.onDisconnect = onDisconnect;
    this.sessionId = null;
    this.activeTurnId = null;
    this.busy = false;
    this.proc = null;
    this.currentTurn = null;
    this.approvalsSeen = [];
    this.events = [];
  }

  get pid() {
    return this.proc?.pid ?? null;
  }

  get alive() {
    return Boolean(this.proc?.alive);
  }

  async start() {
    const slot = this.slotPool ? this.slotPool.reserve() : null;
    const isAcp = ["claude", "vibe", "opencode"].includes(this.agent);
    try {
      this.proc = new JsonRpcProcess({
        agent: this.agent,
        cwd: this.cwd,
        env: this.env,
        jsonrpc: isAcp,
        slot,
        onPid: this.onPid,
        onNotification: (msg) => this.#handleNotification(msg),
        onServerRequest: (msg) => this.#handleServerRequest(msg),
        onExit: (code, signal) => this.#handleExit(code, signal),
      });
      await this.#initialize();
      return this;
    } catch (err) {
      // Une initialisation ratée ne doit laisser aucun processus derrière elle.
      if (this.proc) {
        await this.proc.killAbrupt().catch(() => {});
      } else {
        slot?.release();
      }
      throw err;
    }
  }

  /**
   * Envoie un `turn/start` Codex en contournant l'indicateur « occupé » du client jumeau,
   * pour éprouver le refus du simulateur lui-même (tour concurrent sur un même fil).
   */
  rawTurnStart(text) {
    if (this.agent !== "codex") {
      return Promise.reject(new Error("rawTurnStart ne s'applique qu'à Codex."));
    }
    return this.proc.rpc(
      "turn/start",
      {
        threadId: this.sessionId,
        cwd: this.cwd,
        model: "sim-codex-5",
        effort: "medium",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
        serviceTierForTurn: "default",
        input: [{ type: "text", text, text_elements: [] }],
      },
      10_000
    );
  }

  async #initialize() {
    if (this.agent === "codex") {
      await this.proc.rpc("initialize", {
        clientInfo: { name: "svlight-endurance", title: "SVLight Endurance", version: "0.4.0" },
      });
      this.proc.notify("initialized");
    } else if (this.agent === "zcode") {
      const caps = await this.proc.rpc("runtime/capabilities", {});
      if (caps?.sessionWorkspaceRouting !== true) {
        throw new Error("Protocole ZCode non pris en charge.");
      }
    } else {
      const init = await this.proc.rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: this.agent === "claude" ? { subagents: {} } : {},
        clientInfo: { name: "svlight-endurance", title: "SVLight Endurance", version: "0.4.0" },
      });
      if (init?.protocolVersion !== 1) {
        throw new Error("Version ACP non prise en charge.");
      }
    }
  }

  async openSession(existingId = null) {
    if (this.agent === "codex") {
      if (existingId) {
        await this.proc.rpc("thread/read", { threadId: existingId, includeTurns: false });
        await this.proc.rpc("thread/resume", { threadId: existingId, cwd: this.cwd, excludeTurns: true });
        this.sessionId = existingId;
      } else {
        const res = await this.proc.rpc("thread/start", { cwd: this.cwd, model: "sim-codex-5" });
        this.sessionId = res.thread.id;
      }
      return this.sessionId;
    }

    if (this.agent === "zcode") {
      const workspace = { workspacePath: this.cwd, workspaceKey: `local:${this.cwd}` };
      if (existingId) {
        await this.proc.rpc("session/lifecycle/ensureReady", { workspace, sessionId: existingId });
        const state = await this.proc.rpc("session/read", {
          sessionId: existingId,
          messageLimit: 40,
          contentProfile: "index",
        });
        this.sessionId = state.session.sessionId;
      } else {
        const state = await this.proc.rpc("session/create", {
          workspace,
          mode: "guarded",
          persistence: "deferred",
        });
        this.sessionId = state.session.sessionId;
      }
      await this.proc.rpc("session/subscribe", {
        sessionId: this.sessionId,
        deliveryKind: "desktop-continuous",
      });
      return this.sessionId;
    }

    // ACP (claude, vibe, opencode)
    if (existingId) {
      const res = await this.proc.rpc("session/load", {
        cwd: this.cwd,
        mcpServers: [],
        sessionId: existingId,
      });
      this.sessionId = res.sessionId || existingId;
    } else {
      const res = await this.proc.rpc("session/new", { cwd: this.cwd, mcpServers: [] });
      this.sessionId = res.sessionId;
    }
    return this.sessionId;
  }

  async readHistory() {
    if (!this.sessionId) return [];
    if (this.agent === "codex") {
      const page = await this.proc.rpc("thread/turns/list", {
        threadId: this.sessionId,
        itemsView: "summary",
        limit: 20,
        cursor: null,
      });
      const turns = [...(page.data || [])].reverse();
      const messages = [];
      for (const turn of turns) {
        for (const item of turn.items || []) {
          if (item.type === "userMessage") {
            const text = (item.content || []).map((c) => c.text || "").join("\n");
            messages.push({ role: "user", turnId: turn.id, text });
          } else if (item.type === "agentMessage") {
            messages.push({ role: "assistant", turnId: turn.id, text: item.text || "" });
          }
        }
      }
      return messages;
    }
    if (this.agent === "zcode") {
      const state = await this.proc.rpc("session/read", {
        sessionId: this.sessionId,
        messageLimit: 40,
        contentProfile: "index",
      });
      return (state.messages || []).map((row) => ({
        role: row.info?.role,
        messageId: row.info?.messageId,
        text: (row.parts || []).filter((p) => p.type === "text").map((p) => p.text).join(""),
      }));
    }
    // ACP history is replayed via session/load notifications
    return this.events
      .filter((e) => e.method === "session/update" && ["user_message_chunk", "agent_message_chunk"].includes(e.params?.update?.sessionUpdate))
      .map((e) => ({
        role: e.params.update.sessionUpdate === "user_message_chunk" ? "user" : "assistant",
        messageId: e.params.update.messageId,
        text: e.params.update.content?.text || "",
      }));
  }

  async sendPrompt(text, { onAccepted, onFirstChunk, timeoutMs = 60_000 } = {}) {
    if (!this.sessionId) throw new Error("Aucune session ouverte.");
    if (this.busy) throw new Error("Agent occupé.");
    this.busy = true;
    const startedAt = Date.now();
    let firstChunkAt = null;
    const chunks = [];

    try {
      if (this.agent === "codex") {
        let resolveDone;
        let rejectDone;
        const donePromise = new Promise((res, rej) => {
          resolveDone = res;
          rejectDone = rej;
        });
        donePromise.catch(() => {});
        const timer = setTimeout(() => rejectDone(new Error("Délai dépassé sur le tour Codex.")), timeoutMs);
        timer.unref?.();
        this.currentTurn = {
          chunks,
          onChunk: (delta) => {
            if (firstChunkAt === null) {
              firstChunkAt = Date.now();
              onFirstChunk?.(firstChunkAt - startedAt);
            }
            chunks.push(delta);
          },
          finish: (status, error) => {
            clearTimeout(timer);
            resolveDone({ status, error });
          },
          fail: (err) => {
            clearTimeout(timer);
            rejectDone(err);
          },
        };
        try {
          const res = await this.proc.rpc(
            "turn/start",
            {
              threadId: this.sessionId,
              cwd: this.cwd,
              model: "sim-codex-5",
              effort: "medium",
              approvalPolicy: "on-request",
              approvalsReviewer: "user",
              sandboxPolicy: { type: "workspaceWrite", networkAccess: false },
              serviceTierForTurn: "default",
              input: [{ type: "text", text, text_elements: [] }],
            },
            timeoutMs
          );
          this.activeTurnId = res?.turn?.id || null;
          onAccepted?.({ turnId: this.activeTurnId, sessionId: this.sessionId });
          const outcome = await donePromise;
          return {
            status: outcome.status,
            error: outcome.error || null,
            turnId: this.activeTurnId,
            chunks,
            text: chunks.join(""),
            firstChunkMs: firstChunkAt ? firstChunkAt - startedAt : null,
            durationMs: Date.now() - startedAt,
          };
        } finally {
          clearTimeout(timer);
        }
      }

      if (this.agent === "zcode") {
        let resolveDone;
        let rejectDone;
        const donePromise = new Promise((res, rej) => {
          resolveDone = res;
          rejectDone = rej;
        });
        donePromise.catch(() => {});
        const timer = setTimeout(() => rejectDone(new Error("Délai dépassé sur le tour ZCode.")), timeoutMs);
        timer.unref?.();
        this.currentTurn = {
          chunks,
          onChunk: (delta) => {
            if (firstChunkAt === null) {
              firstChunkAt = Date.now();
              onFirstChunk?.(firstChunkAt - startedAt);
            }
            chunks.push(delta);
          },
          finish: (payload) => {
            clearTimeout(timer);
            resolveDone(payload);
          },
          fail: (err) => {
            clearTimeout(timer);
            rejectDone(err);
          },
        };
        try {
          const sent = await this.proc.rpc("session/send", {
            sessionId: this.sessionId,
            content: text,
          });
          this.activeTurnId = sent?.turnId || null;
          onAccepted?.({ turnId: this.activeTurnId, sessionId: this.sessionId });
          const payload = await donePromise;
          if (payload.loginRequired) {
            return {
              status: "auth_required",
              loginRequired: true,
              turnId: this.activeTurnId,
              chunks,
              text: chunks.join(""),
              firstChunkMs: firstChunkAt ? firstChunkAt - startedAt : null,
              durationMs: Date.now() - startedAt,
            };
          }
          return {
            status: payload.resultType === "cancelled" ? "interrupted" : payload.failed ? "failed" : "completed",
            error: payload.error || null,
            turnId: this.activeTurnId,
            chunks,
            text: chunks.join("") || payload.response || "",
            firstChunkMs: firstChunkAt ? firstChunkAt - startedAt : null,
            durationMs: Date.now() - startedAt,
          };
        } finally {
          clearTimeout(timer);
        }
      }

      // ACP (claude, vibe, opencode)
      this.currentTurn = {
        chunks,
        onChunk: (delta) => {
          if (firstChunkAt === null) {
            firstChunkAt = Date.now();
            onFirstChunk?.(firstChunkAt - startedAt);
          }
          chunks.push(delta);
        },
        fail: () => {},
      };
      const res = await this.proc.rpc(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
        },
        timeoutMs
      );
      this.activeTurnId = res?.turnId || null;
      if (res?.stopReason === "end_turn") {
        onAccepted?.({ turnId: this.activeTurnId, sessionId: this.sessionId });
      }
      return {
        status: res?.stopReason === "cancelled" ? "interrupted" : "completed",
        stopReason: res?.stopReason,
        turnId: this.activeTurnId,
        chunks,
        text: chunks.join(""),
        firstChunkMs: firstChunkAt ? firstChunkAt - startedAt : null,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      this.currentTurn = null;
      this.activeTurnId = null;
      this.busy = false;
    }
  }

  async cancel() {
    if (!this.alive || !this.sessionId) return;
    if (this.agent === "codex") {
      if (this.activeTurnId) {
        await this.proc.rpc("turn/interrupt", {
          threadId: this.sessionId,
          turnId: this.activeTurnId,
        });
      }
    } else if (this.agent === "zcode") {
      await this.proc.rpc("session/stop", { sessionId: this.sessionId });
    } else {
      this.proc.notify("session/cancel", { sessionId: this.sessionId });
    }
  }

  async close() {
    if (this.alive && this.sessionId) {
      try {
        if (this.agent === "codex") {
          await this.proc.rpc("thread/unsubscribe", { threadId: this.sessionId }, 2000);
        } else {
          await this.proc.rpc("session/close", { sessionId: this.sessionId }, 2000);
        }
      } catch {
        // Best-effort graceful close
      }
    }
    if (this.proc) await this.proc.close();
  }

  async killAbrupt() {
    if (this.proc) await this.proc.killAbrupt();
  }

  #handleNotification(msg) {
    this.events.push(msg);
    if (this.events.length > 500) this.events.shift();

    if (this.agent === "codex") {
      if (msg.method === "item/agentMessage/delta") {
        this.currentTurn?.onChunk(msg.params?.delta || "");
      } else if (msg.method === "turn/completed") {
        const turn = msg.params?.turn || {};
        this.currentTurn?.finish(turn.status || "completed", turn.error?.message || null);
      }
      return;
    }

    if (this.agent === "zcode") {
      if (msg.method === "session/event") {
        const type = msg.params?.type;
        const payload = msg.params?.payload || {};
        if (type === "model.streaming" && payload.kind === "text_delta") {
          this.currentTurn?.onChunk(payload.delta || "");
        } else if (type === "turn.completed") {
          this.currentTurn?.finish({ resultType: payload.resultType, response: payload.response });
        } else if (type === "turn.failed") {
          const errMsg = payload.error?.message || "Le tour ZCode a échoué.";
          const loginRequired =
            errMsg.includes("project_token_login_required") ||
            errMsg.includes("project_token_login_failed");
          this.currentTurn?.finish({ failed: true, loginRequired, error: errMsg });
        }
      }
      return;
    }

    // ACP
    if (msg.method === "session/update") {
      const update = msg.params?.update || {};
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        this.currentTurn?.onChunk(update.content.text || "");
      }
    }
  }

  #handleServerRequest(msg) {
    this.events.push(msg);
    const { id, method, params = {} } = msg;

    if (this.agent === "zcode" && method === "session/requestRuntimePreferences") {
      this.proc.writeRaw({
        id,
        result: {
          nativeSearchEnhancementsEnabled: false,
          agentAlwaysBackgroundEnabled: false,
          askUserQuestionAutoResolutionEnabled: false,
        },
      });
      return;
    }
    if (this.agent === "zcode" && method === "session/readReplyLanguage") {
      this.proc.writeRaw({ id, result: { language: null } });
      return;
    }

    const isApproval =
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval" ||
      method === "session/request_permission" ||
      method === "interaction/requestPermission";

    if (!isApproval) {
      const errEnv = this.proc.jsonrpc
        ? { jsonrpc: "2.0", id, error: { code: -32601, message: "Interaction indisponible" } }
        : { id, error: { code: -32601, message: "Interaction indisponible" } };
      this.proc.writeRaw(errEnv);
      return;
    }

    this.approvalsSeen.push({ id, method, params });
    const decision = this.approvalHandler
      ? this.approvalHandler({ agent: this.agent, id, method, params })
      : "allow";

    Promise.resolve(decision).then((choice) => {
      if (!this.alive) return;
      if (this.agent === "codex") {
        const mapped =
          choice === "allow" ? "accept" : choice === "deny" ? "decline" : choice;
        this.proc.writeRaw({ id, result: { decision: mapped } });
      } else if (this.agent === "zcode") {
        const mapped = choice === "allow" || choice === "accept" ? "allow" : "deny";
        this.proc.writeRaw({ id, result: { decision: mapped } });
      } else {
        if (choice === "cancel") {
          this.proc.writeRaw({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
        } else {
          const optionId =
            choice === "allow" || choice === "accept"
              ? "allow_once"
              : choice === "deny" || choice === "decline"
                ? "reject_once"
                : choice;
          this.proc.writeRaw({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "selected", optionId } },
          });
        }
      }
    }).catch(() => {});
  }

  #handleExit(code, signal) {
    const err = new Error(`Connexion ${this.agent} perdue (code=${code}, signal=${signal}).`);
    this.currentTurn?.fail(err);
    this.onDisconnect?.({ agent: this.agent, sessionId: this.sessionId, code, signal, at: Date.now() });
  }
}
