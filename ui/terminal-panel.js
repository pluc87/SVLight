import { $, element, button, report, tabNode } from "./dom.js";
import { t } from "./i18n.js";
import { terminalTheme } from "./appearance.js";

export function terminalPanel({ api, agentNames, renderAgents, addContext, explain }) {
  let activeShell;
  let shellNumber = 0;
  const terminals = new Map();
  const detailedAgents = new Set();
  document.addEventListener("vslight:appearancechange", () => {
    for (const { xterm } of terminals.values()) xterm.options.theme = terminalTheme();
  });
  function fitTerminal(record) {
    if (record.host.hidden || !record.host.clientWidth || !record.host.clientHeight) return;
    record.fit.fit();
    if (record.started && !record.exited) {
      const { cols, rows } = record.xterm;
      const size = `${cols}x${rows}`;
      if (size === record.size) return;
      record.size = size;
      api("terminal/resize", { id: record.id, cols, rows }).catch(report);
    }
  }

  async function startTerminal(kind, resume = false) {
    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    const id = crypto.randomUUID();
    const shell = kind === "shell";
    const host = element("div", "", "terminal-host");
    $(shell ? "terminal-body" : "agent-terminal").append(host);
    const fit = new FitAddon();
    const xterm = new Terminal({
      convertEol: false, cursorBlink: true, fontFamily: "Consolas, monospace", fontSize: 13,
      scrollback: 1000, theme: terminalTheme(),
    });
    xterm.parser.registerOscHandler(8, () => true);
    xterm.parser.registerOscHandler(52, () => true);
    xterm.loadAddon(fit);
    xterm.open(host);
    let inputQueue = Promise.resolve();
    const send = (text) => {
      inputQueue = inputQueue.then(() => api("terminal/input", { id, text })).catch(report);
      return inputQueue;
    };
    xterm.onData(send);
    const record = { id, kind, host, fit, xterm, send, title: shell ? `Shell ${++shellNumber}` : agentNames[kind] };
    terminals.set(id, record);
    const canPaste = () => record.started && !record.exited && terminals.get(id) === record && host.getClientRects().length > 0;
    host.addEventListener("contextmenu", async (event) => {
      if (event.button !== 2) return;
      event.preventDefault();
      event.stopPropagation();
      const selection = xterm.getSelection();
      const screen = host.querySelector(".xterm-screen")?.getBoundingClientRect();
      const row = screen?.height ? Math.floor((event.clientY - screen.top) * xterm.rows / screen.height) : -1;
      const buffer = xterm.buffer.active;
      const line = row >= 0 && row < xterm.rows ? buffer.getLine(buffer.viewportY + row)?.translateToString(true) : "";
      const source = selection.trim() || line?.trim();
      if (source) {
        const menu = $("terminal-selection-menu");
        menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - 190)) + "px";
        menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - 160)) + "px";
        const actions = [button(t("Expliquer cette erreur"), () => {
          menu.hidePopover();
          explain(source.slice(0, 16_000));
        })];
        if (selection.trim()) actions.push(...Object.entries(agentNames).filter(([agent]) => agent !== "zcode").map(([agent, name]) =>
          button(t("Envoyer à ", "Send to ") + name, () => {
            menu.hidePopover();
            addContext(agent, t("Sélection du terminal", "Terminal selection") + "\n\n" + selection.slice(0, 16000));
          })));
        if (canPaste() && navigator.clipboard?.readText) actions.push(button(t("Coller"), async () => {
          menu.hidePopover();
          const text = await navigator.clipboard.readText();
          if (text && canPaste()) { xterm.focus(); xterm.paste(text); }
        }));
        menu.replaceChildren(...actions);
        if (!menu.matches(":popover-open")) menu.showPopover();
        actions[0]?.focus();
        return;
      }
      if (!canPaste()) return;
      try {
        const text = await navigator.clipboard.readText();
        if (text && canPaste()) {
          xterm.focus();
          xterm.paste(text);
        }
      } catch (error) {
        if (canPaste()) report(error);
      }
    }, { capture: true });
    record.observer = new ResizeObserver(() => fitTerminal(record));
    record.observer.observe(host);
    if (shell) selectShell(id);
    else renderAgents();
    fitTerminal(record);
    try {
      await api("terminal/start", { id, kind, resume, detailed: detailedAgents.has(kind), cols: xterm.cols, rows: xterm.rows });
      record.started = true;
      if (!shell) renderAgents();
      fitTerminal(record);
      if (!host.hidden) xterm.focus();
    } catch (error) {
      removeTerminal(record);
      report(error);
    }
  }

  function removeTerminal(record) {
    if (!terminals.delete(record.id)) return;
    record.observer.disconnect();
    record.xterm.dispose();
    record.host.remove();
    if (record.kind === "shell") {
      if (activeShell === record.id) activeShell = Array.from(terminals.values()).find((entry) => entry.kind === "shell")?.id;
      selectShell(activeShell);
    } else {
      renderAgents();
    }
  }

  async function closeTerminal(record) {
    try {
      if (!record.exited) await api("terminal/close", { id: record.id });
      removeTerminal(record);
    } catch (error) {
      report(error);
    }
  }

  function selectShell(id) {
    activeShell = id;
    const shells = Array.from(terminals.values()).filter((record) => record.kind === "shell");
    $("terminal-empty").hidden = Boolean(shells.length);
    $("terminal-tabs").replaceChildren(...shells.map((record) => {
      record.host.hidden = record.id !== id;
      return tabNode(record.title, record.id === id, () => {
        selectShell(record.id);
        record.xterm.focus();
      }, () => closeTerminal(record));
    }));
  }

  function showTerminal(show) {
    $("layout").classList.toggle("collapsed", !show);
    $("terminal-panel").hidden = !show;
    $("toggle-terminal").setAttribute("aria-expanded", show);
  }

  function waitForOpenCodePalette(terminal) {
    const ready = () => {
      const buffer = terminal.buffer.active;
      for (let row = 0; row < terminal.rows; row++) {
        const line = buffer.getLine(buffer.viewportY + row);
        if (line?.translateToString(true).includes("Search commands")) return true;
      }
      return false;
    };
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (opened) => {
        clearTimeout(timeout);
        subscription.dispose();
        resolve(opened);
      };
      const subscription = terminal.onWriteParsed(() => { if (ready()) finish(true); });
      const timeout = setTimeout(() => finish(false), 2000);
    });
  }

  $("new-terminal").onclick = $("open-shell").onclick = () => startTerminal("shell").catch(report);
  $("admin-terminal").onclick = async () => {
    $("admin-terminal").disabled = true;
    try {
      await api("terminal/elevated");
    } catch (error) {
      report(error);
    } finally {
      $("admin-terminal").disabled = false;
    }
  };
  $("toggle-terminal").onclick = () => showTerminal($("terminal-panel").hidden);
  $("hide-terminal").onclick = () => showTerminal(false);

  function handle(event) {
      const terminal = terminals.get(event.id);
      if (event.type === "terminal") terminal?.xterm.write(event.text);
      if (event.type === "terminal-exit" && terminal) {
        terminal.exited = true;
        terminal.title += " · terminé";
        terminal.xterm.writeln(`\r\nProcessus terminé (${event.exitCode}).`);
        if (terminal.kind === "shell") {
          selectShell(activeShell);
        } else {
          terminal.host.append(button("Relancer", () => {
            removeTerminal(terminal);
            startTerminal(terminal.kind).catch(report);
          }, "restart"));
          renderAgents();
        }
      }
  }
  return { terminals, detailedAgents, startTerminal, removeTerminal, closeTerminal, showTerminal, waitForOpenCodePalette, handle };
}
