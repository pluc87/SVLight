// Pilote best-effort d'une fenetre VS Code via le port de debug Electron
// (--remote-debugging-port). Ouvre N terminaux integres et y lance sim-traffic.mjs
// par envoi de touches (aucun clic). Toute erreur est rapportee : le passage
// sera alors declare non comparable, jamais ignore.
//
// Usage : node drive-vscode.mjs --port 9223 --terminals N --sim <chemin sim-traffic.mjs>

import { writeFileSync } from "node:fs";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) =>
  a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true] : null).filter(Boolean));

const PORT = Number(args.port);
const TERMINALS = Number(args.terminals || 0);
const SIM = args.sim;
const STATE = args.state || null;

async function waitForPage(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page" && !/devtools/i.test(t.url || ""));
      if (page) return page;
    } catch { /* port pas ouvert */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("Cible DevTools VS Code introuvable (timeout).");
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
    ws.onerror = () => reject(new Error("WebSocket en erreur"));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || "erreur CDP"));
        else res(msg.result);
      }
    };
  });
}

const report = { terminals: 0, errors: [] };

async function main() {
  const page = await waitForPage();
  const client = await connect(page.webSocketDebuggerUrl);

  async function key(type, key, code, modifiers = 0, text = undefined) {
    await client.send("Input.dispatchKeyEvent", { type, key, code, modifiers, text });
  }

  for (let i = 1; i <= TERMINALS; i++) {
    try {
      // Ctrl+` : terminal integre.
      await key("keyDown", "`", "Backquote", 2);
      await key("keyUp", "`", "Backquote", 2);
      await new Promise((r) => setTimeout(r, 1200));
      await client.send("Input.insertText", { text: `node "${SIM}"` });
      await key("keyDown", "Enter", "Enter", 0);
      await key("keyUp", "Enter", "Enter", 0);
      report.terminals += 1;
      if (STATE) writeFileSync(STATE, JSON.stringify({ at: Date.now(), terminals: report.terminals }));
      await new Promise((r) => setTimeout(r, 800));
    } catch (error) {
      report.errors.push(`terminal#${i}: ${String(error).slice(0, 200)}`);
    }
  }
  console.log(JSON.stringify(report));
  process.exit(report.errors.length ? 1 : 0);
}

main().catch((error) => {
  report.errors.push(String(error));
  console.log(JSON.stringify(report));
  process.exit(1);
});
