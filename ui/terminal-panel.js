import { $, element, button, report, status, tabNode } from "./dom.js";
import { t } from "./i18n.js";
import { terminalTheme } from "./appearance.js";
import { terminalLinkAt, terminalLinks } from "./terminal-links.js";

export function terminalPanel({ api, agentNames, renderAgents, addContext, explain }) {
  let activeShell;
  let shellNumber = 0;
  const terminals = new Map();
  const detailedAgents = new Set();
  document.addEventListener("vslight:appearancechange", () => {
    for (const { xterm } of terminals.values()) xterm.options.theme = terminalTheme();
  });
  const visible = (record) => record.mount.clientWidth > 0 && record.mount.clientHeight > 0;

  async function syncTerminalSize(record) {
    if (!record.started || record.exited || record.resizing) return;
    record.resizing = true;
    try {
      while (terminals.has(record.id) && !record.exited && visible(record)) {
        const { cols, rows } = record.xterm;
        const size = `${cols}x${rows}`;
        if (size === record.size) break;
        await api("terminal/resize", { id: record.id, cols, rows });
        record.size = size;
      }
    } finally {
      record.resizing = false;
    }
  }

  function scheduleFit(record) {
    if (record.fitFrame !== undefined) return;
    record.fitFrame = requestAnimationFrame(() => {
      record.fitFrame = undefined;
      if (!visible(record)) return;
      record.fit.fit();
      syncTerminalSize(record).catch(report);
    });
  }

  async function startTerminal(kind, resume = false, cwd) {
    const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
    const id = crypto.randomUUID();
    const shell = kind === "shell";
    const host = element("div", "", "terminal-host");
    const mount = element("div", "", "terminal-mount");
    host.append(mount);
    $(shell ? "terminal-body" : "agent-terminal").append(host);
    const fit = new FitAddon();
    const xterm = new Terminal({
      convertEol: false, cursorBlink: true, fontFamily: "Consolas, monospace", fontSize: 13,
      scrollback: 1000, theme: terminalTheme(),
    });
    xterm.parser.registerOscHandler(8, () => true);
    xterm.parser.registerOscHandler(52, () => true);
    const openLink = (url) => api("shell/open-url", { url }).catch(report);
    xterm.registerLinkProvider({
      provideLinks(row, callback) {
        const links = terminalLinks(xterm, row - 1).map(({ address, range }) => ({
          range, text: address, activate: () => openLink(address),
        }));
        callback(links.length ? links : undefined);
      },
    });
    xterm.loadAddon(fit);
    xterm.open(mount);
    let inputQueue = Promise.resolve();
    const send = (text) => {
      inputQueue = inputQueue.then(() => api("terminal/input", { id, text })).catch(report);
      return inputQueue;
    };
    xterm.onData(send);
    const record = { id, kind, host, mount, fit, xterm, send, title: shell ? `Shell ${++shellNumber}` : agentNames[kind] };
    terminals.set(id, record);
    const canPaste = () => record.started && !record.exited && terminals.get(id) === record && host.getClientRects().length > 0;
    const canCopy = Boolean(navigator.clipboard?.writeText);
    const copy = (selection) => navigator.clipboard.writeText(selection);
    const pasteClipboard = async () => {
      const text = await navigator.clipboard.readText();
      if (text && canPaste()) { xterm.focus(); xterm.paste(text); }
    };
    xterm.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
          event.key.toLowerCase() !== "c" || !canCopy || !xterm.hasSelection()) return true;
      event.preventDefault();
      copy(xterm.getSelection()).catch(report);
      return false;
    });
    host.addEventListener("contextmenu", async (event) => {
      if (event.button !== 2) return;
      event.preventDefault();
      event.stopPropagation();
      const selection = xterm.getSelection();
      const screen = host.querySelector(".xterm-screen")?.getBoundingClientRect();
      const row = screen?.height ? Math.floor((event.clientY - screen.top) * xterm.rows / screen.height) : -1;
      const buffer = xterm.buffer.active;
      const column = screen?.width ? Math.floor((event.clientX - screen.left) * xterm.cols / screen.width) : -1;
      const link = row >= 0 && row < xterm.rows && column >= 0 && column < xterm.cols ?
        terminalLinkAt(xterm, buffer.viewportY + row, column) : undefined;
      const line = row >= 0 && row < xterm.rows ? buffer.getLine(buffer.viewportY + row)?.translateToString(true) : "";
      const source = selection.trim() || line?.trim();
      if (source || selection && canCopy || link) {
        const menu = $("terminal-selection-menu");
        const actions = [];
        if (link) {
          actions.push(button(t("Ouvrir dans le navigateur"), () => {
            menu.hidePopover();
            return openLink(link.address);
          }));
          if (canCopy) actions.push(button(t("Copier l’adresse du lien"), async () => {
            menu.hidePopover();
            await copy(link.address);
            status(t("Adresse du lien copiée."));
          }));
        }
        if (selection && canCopy) actions.push(button(t("Copier"), () => {
          menu.hidePopover();
          xterm.focus();
          return copy(selection);
        }));
        if (canPaste() && navigator.clipboard?.readText) actions.push(button(t("Coller"), () => {
          menu.hidePopover();
          return pasteClipboard();
        }));
        if (source) actions.push(button(t("Expliquer cette erreur"), () => {
          menu.hidePopover();
          explain(source.slice(0, 16_000));
        }));
        if (selection.trim()) actions.push(...Object.entries(agentNames).filter(([agent]) => agent !== "zcode").map(([agent, name]) =>
          button(t("Envoyer à ", "Send to ") + name, () => {
            menu.hidePopover();
            addContext(agent, t("Sélection du terminal", "Terminal selection") + "\n\n" + selection.slice(0, 16000));
          })));
        menu.replaceChildren(...actions);
        if (!menu.matches(":popover-open")) menu.showPopover();
        menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth)) + "px";
        menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight)) + "px";
        actions[0]?.focus();
        return;
      }
      if (!canPaste() || !navigator.clipboard?.readText) return;
      try {
        await pasteClipboard();
      } catch (error) {
        if (canPaste()) report(error);
      }
    }, { capture: true });
    record.observer = new ResizeObserver(() => scheduleFit(record));
    record.observer.observe(mount);
    if (shell) {
      selectShell(id);
      showTerminal(true);
    }
    else renderAgents();
    if (visible(record)) fit.fit();
    try {
      const { cols, rows } = xterm;
      await api("terminal/start", { id, kind, resume, cwd, detailed: detailedAgents.has(kind), cols, rows });
      record.size = `${cols}x${rows}`;
      record.started = true;
      if (!shell) renderAgents();
      scheduleFit(record);
      if (!host.hidden) xterm.focus();
      return record;
    } catch (error) {
      removeTerminal(record);
      report(error);
    }
  }

  function removeTerminal(record) {
    if (!terminals.delete(record.id)) return;
    record.observer.disconnect();
    if (record.fitFrame !== undefined) cancelAnimationFrame(record.fitFrame);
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
    const shell = terminals.get(activeShell);
    if (show && shell) scheduleFit(shell);
  }

  async function pasteCommand(text) {
    const command = text.replace(/[\r\n]+$/, "");
    if (!command.trim()) return;
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(command)) {
      throw Error(t("Cette commande contient des caractères de contrôle."));
    }
    showTerminal(true);
    let shell = terminals.get(activeShell);
    if (!shell?.started || shell.exited) shell = await startTerminal("shell");
    if (!shell || shell.exited || activeShell !== shell.id || !terminals.has(shell.id)) return;
    if (/[\r\n\t]/.test(command) && !shell.xterm.modes.bracketedPasteMode) {
      await navigator.clipboard.writeText(command);
      status(t("Commande copiée. Ce terminal ne prend pas en charge le collage multiligne protégé."));
      return;
    }
    shell.xterm.focus();
    shell.xterm.paste(command);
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
  return { terminals, detailedAgents, startTerminal, removeTerminal, closeTerminal, showTerminal, pasteCommand, waitForOpenCodePalette, handle };
}
