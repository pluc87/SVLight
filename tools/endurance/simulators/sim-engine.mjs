import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export function hashString(input) {
  let h = 2166136261 >>> 0;
  const text = String(input ?? "");
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function createRng(seed = 13122026) {
  let state = (typeof seed === "number" ? seed : hashString(seed)) >>> 0;
  if (state === 0) state = 0x9e3779b9;
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      if (max <= min) return min;
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick(list) {
      return list[Math.floor(this.next() * list.length)];
    },
    uuid(prefix = "00000000") {
      const hex = (count) => {
        let out = "";
        for (let i = 0; i < count; i++) {
          out += Math.floor(this.next() * 16).toString(16);
        }
        return out;
      };
      const head = String(prefix).replace(/[^a-f0-9]/gi, "").padEnd(8, "0").slice(0, 8).toLowerCase();
      return `${head}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
    },
  };
}

export function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(Object.assign(new Error("aborted"), { name: "AbortError" }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function loadEnvConfig() {
  const raw = process.env.SVLIGHT_SIM_CONFIG;
  if (!raw) return {};
  try {
    if (raw.trim().startsWith("{")) {
      return JSON.parse(raw);
    }
    if (existsSync(raw)) {
      return JSON.parse(readFileSync(raw, "utf8"));
    }
  } catch {
    return {};
  }
  return {};
}

export function extractLinkedMarker(text) {
  const match = /Suivi SVLight · message ([^\s·]+) · tentative ([^\s·]+)/.exec(String(text ?? ""));
  if (!match) return null;
  return { messageId: match[1], attemptId: match[2] };
}

function extractSimJsonTag(text) {
  const marker = "[SIM:";
  const start = text.indexOf(marker);
  if (start === -1) return null;
  const open = start + marker.length;
  if (text[open] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        if (text[i + 1] === "]") {
          return text.slice(open, i + 1);
        }
        return null;
      }
    }
  }
  return null;
}

export function parseSimDirective(promptText, defaults = {}) {
  const text = String(promptText ?? "");
  let inline = {};
  const rawJson = extractSimJsonTag(text);
  if (rawJson) {
    try {
      inline = JSON.parse(rawJson);
    } catch {
      inline = {};
    }
  }
  const linked = extractLinkedMarker(text);
  const merged = {
    chunkDelayMs: 5,
    initialDelayMs: 0,
    silentMs: 0,
    chunks: 3,
    ...defaults,
    ...inline,
  };
  if (linked) {
    if (!merged.messageId) merged.messageId = linked.messageId;
    if (!merged.attemptId) merged.attemptId = linked.attemptId;
  }
  if (!merged.id) {
    merged.id = merged.messageId || `msg-${createHash("sha256").update(text).digest("hex").slice(0, 10)}`;
  }
  return merged;
}

export function buildReplyChunks(directive, context) {
  const { agent, sessionId, turnId } = context;
  const ack = `[ENDURANCE_ACK id=${directive.id} attempt=${directive.attemptId ?? "none"} turn=${turnId} agent=${agent} session=${sessionId}]`;
  if (Array.isArray(directive.chunks) && directive.chunks.length > 0) {
    const copy = directive.chunks.map((chunk) => String(chunk));
    if (!copy.join("").includes("[ENDURANCE_ACK")) {
      copy.push(`\n${ack}`);
    }
    return copy;
  }
  if (typeof directive.replyText === "string") {
    const body = directive.replyText.includes("[ENDURANCE_ACK")
      ? directive.replyText
      : `${directive.replyText}\n${ack}`;
    const count = Math.max(1, Number(directive.chunks) || 3);
    return splitIntoChunks(body, count);
  }
  const count = Math.max(1, Math.min(64, Number(directive.chunks) || 3));
  const lines = [];
  for (let i = 1; i <= count; i++) {
    if (i === count) {
      lines.push(`Segment ${i}/${count} terminé.\n${ack}`);
    } else {
      lines.push(`Segment ${i}/${count} (${agent}) · traitement déterministe en cours.\n`);
    }
  }
  if (directive.relay) {
    lines.push(`\n${directive.relay}`);
  }
  return lines;
}

function splitIntoChunks(text, count) {
  if (count <= 1 || text.length <= count) return [text];
  const size = Math.ceil(text.length / count);
  const parts = [];
  for (let i = 0; i < text.length; i += size) {
    parts.push(text.slice(i, i + size));
  }
  return parts;
}

export function safeWriteWorkspaceFile(cwd, spec) {
  if (!spec || typeof spec.path !== "string") return null;
  const root = resolve(cwd);
  const target = resolve(root, spec.path);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.split(/[\\/]/).includes(".git")) {
    throw new Error("Écriture refusée hors du dossier de travail temporaire.");
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, String(spec.content ?? ""), "utf8");
  return rel.replace(/\\/g, "/");
}

export function resolveStateDir(agent) {
  const explicit = process.env.SVLIGHT_SIM_STATE_DIR;
  if (explicit) return resolve(explicit, agent);
  switch (agent) {
    case "codex":
      if (process.env.CODEX_HOME) return resolve(process.env.CODEX_HOME, "sim-state");
      break;
    case "claude":
      if (process.env.CLAUDE_CONFIG_DIR) return resolve(process.env.CLAUDE_CONFIG_DIR, "sim-state");
      break;
    case "vibe":
      if (process.env.VIBE_HOME) return resolve(process.env.VIBE_HOME, "sim-state");
      break;
    case "opencode":
      if (process.env.XDG_STATE_HOME) return resolve(process.env.XDG_STATE_HOME, "sim-state");
      if (process.env.XDG_DATA_HOME) return resolve(process.env.XDG_DATA_HOME, "sim-state");
      break;
    case "zcode":
      if (process.env.ZCODE_DATA_BASE_DIR) return resolve(process.env.ZCODE_DATA_BASE_DIR, "sim-state");
      break;
  }
  return resolve(tmpdir(), `svlight-sim-ephemeral-${agent}-${process.pid}`);
}

function syncSleepMs(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export class PersistentStore {
  constructor(agent, fileName = "store.json") {
    this.dir = resolveStateDir(agent);
    this.file = join(this.dir, fileName);
    this.storeLock = `${this.file}.lock`;
    this.locksDir = join(this.dir, "locks");
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(this.locksDir, { recursive: true });
  }

  #withStoreLock(fn) {
    mkdirSync(this.dir, { recursive: true });
    const deadline = Date.now() + 5000;
    let fd = null;
    while (fd === null) {
      try {
        fd = openSync(this.storeLock, "wx");
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        try {
          const st = statSync(this.storeLock);
          if (Date.now() - st.mtimeMs > 4000) {
            unlinkSync(this.storeLock);
            continue;
          }
        } catch {
          // Lock was just released.
        }
        if (Date.now() > deadline) {
          try {
            unlinkSync(this.storeLock);
          } catch {
            // Ignore
          }
          fd = openSync(this.storeLock, "wx");
          break;
        }
        syncSleepMs(5);
      }
    }
    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Ignore
      }
      try {
        unlinkSync(this.storeLock);
      } catch {
        // Ignore
      }
    }
  }

  read(fallback) {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (!existsSync(this.file)) return structuredClone(fallback);
      try {
        return JSON.parse(readFileSync(this.file, "utf8"));
      } catch (err) {
        if (attempt < 5 && ["EBUSY", "EPERM", "EACCES"].includes(err?.code)) {
          syncSleepMs(5);
          continue;
        }
        return structuredClone(fallback);
      }
    }
    return structuredClone(fallback);
  }

  write(data) {
    mkdirSync(this.dir, { recursive: true });
    const payload = JSON.stringify(data, null, 2);
    const temp = `${this.file}.${process.pid}.${Date.now()}.${Math.floor(Math.random() * 1e6)}.tmp`;
    writeFileSync(temp, payload, "utf8");
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        renameSync(temp, this.file);
        return;
      } catch (err) {
        if (attempt < 9 && ["EPERM", "EBUSY", "EACCES"].includes(err?.code)) {
          syncSleepMs(5 + attempt * 3);
          continue;
        }
        try {
          unlinkSync(temp);
        } catch {
          // Ignore
        }
        throw err;
      }
    }
  }

  mutate(fallback, updater) {
    return this.#withStoreLock(() => {
      const state = this.read(fallback);
      const result = updater(state);
      this.write(state);
      return result;
    });
  }

  acquireWriterLock(threadId) {
    const safe = String(threadId).replace(/[^a-zA-Z0-9_-]/g, "_");
    const lockPath = join(this.locksDir, `${safe}.lock`);
    if (existsSync(lockPath)) {
      try {
        const holder = JSON.parse(readFileSync(lockPath, "utf8"));
        if (holder.pid && holder.pid !== process.pid && isPidAlive(holder.pid)) {
          return false;
        }
      } catch {
        // Stale or corrupt lock; replace it.
      }
    }
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
    return true;
  }

  releaseWriterLock(threadId) {
    const safe = String(threadId).replace(/[^a-zA-Z0-9_-]/g, "_");
    const lockPath = join(this.locksDir, `${safe}.lock`);
    try {
      if (existsSync(lockPath)) {
        const holder = JSON.parse(readFileSync(lockPath, "utf8"));
        if (holder.pid === process.pid) unlinkSync(lockPath);
      }
    } catch {
      // Ignore cleanup race.
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function auditSimEvent(event) {
  const file = process.env.SVLIGHT_SIM_AUDIT_FILE;
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const sanitized = {
      ts: new Date().toISOString(),
      pid: process.pid,
      agent: event.agent,
      event: event.event,
      sessionId: event.sessionId ?? null,
      turnId: event.turnId ?? null,
      messageId: event.messageId ?? null,
      attemptId: event.attemptId ?? null,
      code: event.code ?? null,
    };
    appendFileSync(file, `${JSON.stringify(sanitized)}\n`, "utf8");
  } catch {
    // Best-effort audit logging only.
  }
}

export function createJsonLineTransport(onMessage, onClose) {
  let buffer = "";
  let closed = false;
  const write = (obj) => {
    if (closed) return;
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, "");
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      Promise.resolve(onMessage(parsed)).catch((err) => {
        if (parsed && parsed.id !== undefined) {
          const envelope = {
            id: parsed.id,
            error: { code: -32000, message: err?.message || "Erreur du simulateur." },
          };
          if (parsed.jsonrpc) envelope.jsonrpc = "2.0";
          write(envelope);
        }
      });
    }
  });

  const finish = () => {
    if (closed) return;
    closed = true;
    onClose?.();
  };

  process.stdin.on("end", finish);
  process.stdin.on("close", finish);
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);

  return {
    write,
    close() {
      finish();
    },
  };
}
