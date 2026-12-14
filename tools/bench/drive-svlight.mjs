// Pilote headless d'une fenetre SVLight via le DevTools de WebView2
// (WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=PORT).
// Passe les routes IPC via window.__TAURI_INTERNALS__.invoke('desktop_request', ...),
// exactement comme ui/app.js. Aucune saisie clavier, aucun clic.
//
// Usage :
//   node drive-svlight.mjs --port 9222 --t0 <epochMs> --state <fichier.json>
//        [--conversations N] [--terminals N] [--bigfile <path>] [--stop-codex]
// Ecrit sur stdout un rapport JSON : tReadyMs, actions[], conversations.

import { writeFileSync } from "node:fs";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) =>
  a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true] : null).filter(Boolean));

const PORT = Number(args.port);
const T0 = Number(args.t0 || Date.now());
const STATE = args.state || null;
const CONVERSATIONS = Number(args.conversations || 0);
const TERMINALS = Number(args.terminals || 0);
const NEW_WINDOWS = Number(args.newwindows || 0);

function writeState(extra = {}) {
  if (!STATE) return;
  writeFileSync(STATE, JSON.stringify({ at: Date.now(), conversations: state.conversations, terminals: state.terminals, ...extra }));
}
const state = { conversations: 0, terminals: 0 };

async function waitForPage(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  let lastList = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const text = await res.text();
      lastList = text.slice(0, 500);
      const targets = JSON.parse(text);
      const page = targets.find((t) => t.type === "page" && /tauri\.localhost|index\.html/.test(t.url || "")) ||
                   targets.find((t) => t.type === "page");
      if (page) return page;
      lastError = "cibles: " + targets.map((t) => `${t.type}:${t.url}`).join(" | ").slice(0, 400);
    } catch (error) { lastError = String(error); }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Page DevTools introuvable (timeout). dernier: ${lastError} | liste: ${lastList}`);
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.onopen = () => resolve({
      send(method, params) {
        seq += 1;
        const id = seq;
        ws.send(JSON.stringify({ id, method, params }));
        return new Promise((res, rej) => { pending.set(id, { res, rej }); });
      },
    });
    ws.onerror = (e) => reject(new Error("WebSocket en erreur"));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    };
  });
}

async function evalJson(client, expression) {
  const result = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error("Exception dans la page : " + JSON.stringify(result.exceptionDetails).slice(0, 400));
  }
  return result.result.value;
}

function invokeRoute(route, params = {}, body = {}) {
  const payload = JSON.stringify({ route, params, body });
  return `window.__TAURI_INTERNALS__.invoke('desktop_request', ${payload})`;
}

const report = { tReadyMs: null, actions: [], errors: [] };

async function main() {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);
  await client.send("Runtime.enable", {});
  // Attendre que l'injection Tauri soit prete (évite une TypeError de course).
  {
    const deadline = Date.now() + 20000;
    for (;;) {
      const r = await client.send("Runtime.evaluate", {
        expression: "typeof window.__TAURI_INTERNALS__ !== 'undefined' && typeof window.__TAURI_INTERNALS__.invoke === 'function'",
        returnByValue: true,
      });
      if (r.result.value === true) break;
      if (Date.now() > deadline) throw new Error("__TAURI_INTERNALS__ jamais injecte (timeout).");
      await new Promise((res) => setTimeout(res, 200));
    }
  }
  report.tReadyMs = Date.now() - T0;

  async function doRoute(route, params = {}, body = {}, label = route) {
    try {
      const value = await evalJson(client, invokeRoute(route, params, body));
      report.actions.push({ route: label, ok: true, result: value === undefined ? null : value });
      return value;
    } catch (error) {
      report.actions.push({ route: label, ok: false, error: String(error).slice(0, 300) });
      report.errors.push(`${label}: ${String(error).slice(0, 200)}`);
      return undefined;
    }
  }

  // Sonde : la fenetre repond-elle et le dossier est-il de confiance ?
  const info = await doRoute("info", {}, {}, "info");
  writeState({ trusted: info && info.trusted });

  // Fenetres supplementaires dans la MEME instance (profil partage) : route window/new.
  for (let w = 1; w <= NEW_WINDOWS; w++) {
    await doRoute("window/new", {}, {}, `window/new#${w}`);
    state.windows = (state.windows || 1) + 1;
    writeState();
    await new Promise((r) => setTimeout(r, 2500));
  }

  if (CONVERSATIONS > 0) {
    await doRoute("codex/start", {}, { connection: "banc" }, "codex/start");
    for (let i = 1; i <= CONVERSATIONS; i++) {
      await doRoute("codex/new", {}, {}, `codex/new#${i}`);
      const prepared = await doRoute("codex/prepare-thread", {}, { title: `banc-${i}` }, `codex/prepare-thread#${i}`);
      const prompt = await doRoute("codex/prompt", {}, {
        text: `Message de banc ${i}/${CONVERSATIONS} : calcul deterministe, graine ${i}.`,
        reviewer: "read-only",
      }, `codex/prompt#${i}`);
      state.conversations += 1;
      writeState({ lastThread: prepared && prepared.id, lastTurn: prompt && prompt.id });
      await new Promise((r) => setTimeout(r, 2600)); // laisse le tour simule se terminer
    }
  }

  if (TERMINALS > 0) {
    const sim = args.sim || "sim-traffic.mjs";
    for (let i = 1; i <= TERMINALS; i++) {
      const id = crypto.randomUUID();
      const started = await doRoute("terminal/start", {}, { id, kind: "shell" }, `terminal/start#${i}`);
      if (started !== undefined) {
        await doRoute("terminal/input", {}, { id, text: `node "${sim}"\r` }, `terminal/input#${i}`);
        state.terminals += 1;
        writeState();
      }
    }
  }

  if (args["stop-codex"]) {
    await doRoute("codex/stop", {}, {}, "codex/stop");
  }

  report.conversations = state.conversations;
  report.terminals = state.terminals;
  console.log(JSON.stringify(report));
  process.exit(0);
}

main().catch((error) => {
  report.errors.push(String(error));
  console.log(JSON.stringify(report));
  process.exit(1);
});
