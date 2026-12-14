// Simulateur deterministe de `codex app-server` pour le banc (chantier 4).
// Protocole : JSON-RPC lignes sur stdio, comme src-tauri/src/codex.rs l'attend.
// Aucun appel reseau, aucun compte, aucune cle. Tout est derive de SIM_SEED.
//
// Variables d'environnement :
//   SIM_SEED       graine (defaut 1)
//   SIM_TURN_MS    duree totale d'un tour (defaut 1200)
//   SIM_CHUNKS     nombre de deltas agentMessage (defaut 8)
//   SIM_TEXT_LEN   longueur du texte de reponse (defaut 800)
//   SIM_LOG        fichier journal JSONL des tours (optionnel)

import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const SEED = Number(process.env.SIM_SEED || 1);
const TURN_MS = Number(process.env.SIM_TURN_MS || 1200);
const CHUNKS = Number(process.env.SIM_CHUNKS || 8);
const TEXT_LEN = Number(process.env.SIM_TEXT_LEN || 800);
const LOG = process.env.SIM_LOG || "";

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
  "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let threadCounter = 0;
let turnCounter = 0;
const threads = new Map(); // id -> { id, cwd, name, model }
let lastCwd = process.cwd();

function log(entry) {
  if (LOG) appendFileSync(LOG, JSON.stringify(entry) + "\n");
}

function makeText(seed) {
  const rand = mulberry32(seed);
  let out = "";
  while (out.length < TEXT_LEN) {
    out += WORDS[Math.floor(rand() * WORDS.length)] + " ";
  }
  return out.slice(0, TEXT_LEN);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function handleTurnStart(id, params) {
  turnCounter += 1;
  const threadId = params.threadId;
  const turnId = `turn-${turnCounter}`;
  const itemId = `item-${turnCounter}`;
  const started = Date.now();
  log({ event: "turn/start", turn: turnId, thread: threadId, at: started });
  send({ jsonrpc: "2.0", id, result: { turn: { id: turnId, status: "inProgress" } } });
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  const text = makeText(SEED * 1000 + turnCounter);
  const chunkSize = Math.max(1, Math.ceil(text.length / CHUNKS));
  const stepMs = Math.max(20, Math.floor(TURN_MS / (CHUNKS + 1)));
  let sent = 0;
  const timer = setInterval(() => {
    if (sent >= text.length) {
      clearInterval(timer);
      notify("item/completed", { threadId, item: { id: itemId, type: "agentMessage", text } });
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
      log({ event: "turn/completed", turn: turnId, thread: threadId, ms: Date.now() - started });
      return;
    }
    const delta = text.slice(sent, sent + chunkSize);
    sent += delta.length;
    notify("item/agentMessage/delta", { threadId, itemId, delta });
  }, stepMs);
}

function request(message) {
  const { id, method, params = {} } = message;
  switch (method) {
    case "initialize":
      return { id, result: {} };
    case "thread/start": {
      threadCounter += 1;
      const thread = {
        id: `thread-${threadCounter}`,
        cwd: params.cwd || lastCwd,
        name: "",
        preview: "",
        model: params.model || "sim-model",
        sourceKind: "appServer",
      };
      lastCwd = thread.cwd;
      threads.set(thread.id, thread);
      log({ event: "thread/start", thread: thread.id, cwd: thread.cwd });
      return { id, result: { thread } };
    }
    case "thread/read": {
      const thread = threads.get(params.threadId) || {
        id: params.threadId, cwd: lastCwd, name: "", preview: "", model: "sim-model",
      };
      return { id, result: { thread } };
    }
    case "thread/resume":
      lastCwd = params.cwd || lastCwd;
      return { id, result: { model: "sim-model", thread: threads.get(params.threadId) || { id: params.threadId, cwd: lastCwd } } };
    case "thread/list":
      return { id, result: { data: [...threads.values()], nextCursor: null } };
    case "thread/name/set": {
      const thread = threads.get(params.threadId);
      if (thread) thread.name = params.name;
      return { id, result: {} };
    }
    case "thread/unarchive":
    case "thread/unsubscribe":
    case "thread/compact/start":
      return { id, result: {} };
    case "model/list":
      return { id, result: { data: [{ id: "sim-model", displayName: "Modele simule", model: "sim-model" }], nextCursor: null } };
    case "account/read":
      return { id, result: { account: null } };
    case "account/rateLimits/read":
      return { id, result: { rateLimits: null, rateLimitsByLimitId: null } };
    case "turn/start":
      // La reponse part tout de suite ; les notifications suivent en asynchrone.
      handleTurnStart(id, params);
      return null;
    case "turn/steer":
      return { id, result: {} };
    case "turn/interrupt": {
      const turnId = `turn-${turnCounter}`;
      notify("turn/completed", { threadId: params.threadId, turn: { id: turnId, status: "interrupted" } });
      return { id, result: {} };
    }
    default:
      return { id, error: { code: -32601, message: `Methode inconnue du simulateur : ${method}` } };
  }
}

process.on("uncaughtException", (error) => { log({ event: "uncaught", error: String(error && error.stack || error) }); process.exit(1); });
process.on("unhandledRejection", (reason) => { log({ event: "unhandledRejection", error: String(reason) }); });
log({ event: "sim-start", argv: process.argv.slice(1), seed: SEED });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  line = line.trim();
  if (!line) return;
  log({ event: "recu", line: line.slice(0, 300) });
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined || message.id === null) return; // notification entrante : ignoree
  const response = request(message);
  if (response) send({ jsonrpc: "2.0", ...response });
});
rl.on("close", () => { log({ event: "stdin-close" }); process.exit(0); });
