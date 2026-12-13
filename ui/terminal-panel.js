import { $, element, button, report, status, tabNode } from "./dom.js";
import { t } from "./i18n.js";
import { terminalTheme } from "./appearance.js";
import { terminalLinkAt, terminalLinks } from "./terminal-links.js";
import { terminalSelection } from "./terminal-selection.js";

function nanoOpen(xterm) {
  const buffer = xterm.buffer.active;
  return /^\s*GNU nano\b/i.test(buffer.getLine(buffer.baseY)?.translateToString(true) || "");
}

function canPaste(record) {
  return record.started && !record.exited && record.host.getClientRects().length > 0;
}

async function pasteText(record, text, edit = false) {
  if (!text || !canPaste(record)) return;
  const { xterm } = record;
  const buffer = xterm.buffer.active.type;
  const fullScreen = buffer === "alternate" || nanoOpen(xterm);
  const bracketed = xterm.modes.bracketedPasteMode;
  const unprotected = (value) => !fullScreen && !bracketed && /[\r\n\t]/.test(value);
  if (edit || /[\r\n\t]/.test(text) || text.length > xterm.cols * 2) {
    const { editTerminalPaste } = await import("./terminal-paste.js");
    text = await editTerminalPaste(text, unprotected);
  }
  if (!text || !canPaste(record)) return;
  if (buffer !== xterm.buffer.active.type || fullScreen !== (buffer === "alternate" || nanoOpen(xterm)) ||
      bracketed !== xterm.modes.bracketedPasteMode) {
    throw Error(t("Le terminal a changé de mode. Recommence le collage."));
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) {
    throw Error(t("Cette commande contient des caractères de contrôle."));
  }
  if (new TextEncoder().encode(text).length > 256 * 1024) throw Error(t("Saisie trop longue pour le terminal."));
  const value = fullScreen || unprotected(text) ? text : text.replace(/[\r\n]+$/, "");
  xterm.focus();
  if (value) xterm.paste(value);
}

export function terminalPanel({ api, agentNames, renderAgents, addContext, explain }) {
  let activeShell;
  let shellNumber = 0;
  const terminals = new Map();
  const detailedAgents = new Set();
  document.addEventListener("vslight:appearancechange", () => {
    for (const { xterm } of terminals.values()) xterm.options.theme = terminalTheme();
  });
  const visible = (record) => record.mount.clientWidth > 0 && record.mount.clientHeight > 0;
  const jsonButton = $("terminal-json");
  async function showJson(terminal, selection) {
    const { viewTerminalJson } = await import("./terminal-json.js");
    viewTerminalJson(terminal, selection);
  }
  jsonButton.onclick = () => {
    const terminal = terminals.get(activeShell)?.xterm;
    if (terminal) showJson(terminal, terminal.getSelection()).catch(report);
  };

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
    const history = element("input", "", "terminal-history");
    history.type = "range";
    history.min = "0";
    history.hidden = true;
    history.oninput = () => xterm.scrollToLine(history.valueAsNumber);
    const jump = button("↓", () => { xterm.scrollToBottom(); xterm.focus(); }, "terminal-jump",
      t("Aller à la fin du terminal"));
    jump.hidden = true;
    const pager = element("div", "", "terminal-pager");
    const pagerKey = (key) => () => {
      if (xterm.buffer.active.type !== "alternate" && !nanoOpen(xterm) || record.exited) return;
      xterm.focus();
      return send(key);
    };
    const previousPage = button("↑", pagerKey("\x1b[5~"));
    const nextPage = button("↓", pagerKey("\x1b[6~"));
    const quitPager = button("", () => pagerKey(nanoOpen(xterm) ? "\x18" : "q")());
    pager.append(previousPage, nextPage, quitPager);
    pager.hidden = true;
    host.append(history, jump, pager);
    function updateScrollControls() {
      const { viewportY, baseY, type } = xterm.buffer.active;
      const hasHistory = type === "normal" && baseY > 0;
      host.toggleAttribute("data-scroll-history", hasHistory);
      history.hidden = !hasHistory;
      if (hasHistory) {
        if (history.max !== String(baseY)) history.max = baseY;
        if (history.valueAsNumber !== viewportY) history.valueAsNumber = viewportY;
      }
      jump.hidden = !(hasHistory && viewportY < baseY);
      const nano = nanoOpen(xterm);
      pager.hidden = type !== "alternate" && !nano;
      if (nano !== (pager.dataset.nano === "true")) {
        pager.dataset.nano = String(nano);
        translateScrollControls();
      }
    }
    xterm.onScroll(updateScrollControls);
    xterm.onWriteParsed(updateScrollControls);
    xterm.onResize(updateScrollControls);
    xterm.buffer.onBufferChange(updateScrollControls);
    const lifetime = new AbortController();
    function translateScrollControls() {
      history.ariaLabel = t("Historique du terminal");
      jump.title = jump.ariaLabel = t("Aller à la fin du terminal");
      pager.ariaLabel = t("Navigation plein écran");
      previousPage.title = previousPage.ariaLabel = t("Page précédente");
      nextPage.title = nextPage.ariaLabel = t("Page suivante");
      const nano = pager.dataset.nano === "true";
      quitPager.textContent = t(nano ? "Quitter Nano" : "Quitter (q)");
      quitPager.title = t(nano ? "Quitter Nano" : "Envoyer q au programme plein écran");
    }
    translateScrollControls();
    document.addEventListener("vslight:languagechange", translateScrollControls, { signal: lifetime.signal });
    let inputQueue = Promise.resolve();
    const send = (text) => {
      inputQueue = inputQueue.then(() => api("terminal/input", { id, text })).catch(report);
      return inputQueue;
    };
    xterm.onData(send);
    const record = { id, kind, host, mount, fit, xterm, send, lifetime, title: shell ? `Shell ${++shellNumber}` : agentNames[kind] };
    terminals.set(id, record);
    const canCopy = Boolean(navigator.clipboard?.writeText);
    const copy = (selection) => navigator.clipboard.writeText(selection);
    const pasteClipboard = async (edit) => pasteText(record, await navigator.clipboard.readText(), edit);
    mount.addEventListener("paste", (event) => {
      event.preventDefault();
      event.stopPropagation();
      pasteText(record, event.clipboardData?.getData("text/plain")).catch(report);
    }, { capture: true });
    const selectAll = () => { xterm.focus(); xterm.selectAll(); };
    const extendSelection = terminalSelection(xterm);
    xterm.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !(event.ctrlKey || event.metaKey) || event.altKey) return true;
      const key = event.key.toLowerCase();
      if (event.shiftKey && ["arrowleft", "arrowright", "arrowup", "arrowdown"].includes(key) &&
          xterm.buffer.active.type === "normal" && !nanoOpen(xterm) && extendSelection(key)) {
        event.preventDefault();
        return false;
      }
      if (key === "a" && event.shiftKey) {
        event.preventDefault();
        selectAll();
        return false;
      }
      if (key === "v" && event.shiftKey && navigator.clipboard?.readText) {
        event.preventDefault();
        pasteClipboard(false).catch(report);
        return false;
      }
      if (key !== "c" || event.shiftKey || !canCopy || !xterm.hasSelection()) return true;
      event.preventDefault();
      copy(xterm.getSelection()).catch(report);
      return false;
    });
    host.addEventListener("contextmenu", (event) => {
      if (event.button !== 2) return;
      event.preventDefault();
      event.stopPropagation();
      const selection = xterm.getSelection();
      const screen = host.querySelector(".xterm-screen")?.getBoundingClientRect();
      const row = screen?.height ? Math.floor((event.clientY - screen.top) * xterm.rows / screen.height) : -1;
      const buffer = xterm.buffer.active;
      const nano = nanoOpen(xterm);
      const fullScreen = buffer.type === "alternate" || nano;
      const column = screen?.width ? Math.floor((event.clientX - screen.left) * xterm.cols / screen.width) : -1;
      const link = row >= 0 && row < xterm.rows && column >= 0 && column < xterm.cols ?
        terminalLinkAt(xterm, buffer.viewportY + row, column) : undefined;
      const line = row >= 0 && row < xterm.rows ? buffer.getLine(buffer.viewportY + row)?.translateToString(true) : "";
      const source = selection.trim() || line?.trim();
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
      actions.push(button(t("Tout sélectionner"), () => {
        menu.hidePopover();
        selectAll();
      }));
      if (canPaste(record) && navigator.clipboard?.readText) {
        for (const [label, edit] of [["Coller", false], ["Modifier avant de coller", true]]) {
          actions.push(button(t(label), () => {
            menu.hidePopover();
            return pasteClipboard(edit);
          }));
        }
      }
      if (nano && canPaste(record)) for (const [label, key] of [["Enregistrer dans Nano", "\x0f"], ["Quitter Nano", "\x18"]]) {
        actions.push(button(t(label), () => {
          menu.hidePopover();
          return pagerKey(key)();
        }));
      }
      if (!fullScreen) actions.push(button(t("Afficher le JSON"), () => {
        menu.hidePopover();
        return showJson(xterm, selection);
      }));
      if (!fullScreen && source) actions.push(button(t("Expliquer cette erreur"), () => {
        menu.hidePopover();
        explain(source.slice(0, 16_000));
      }));
      if (!fullScreen && selection.trim()) actions.push(...Object.entries(agentNames).filter(([agent]) => agent !== "zcode").map(([agent, name]) =>
        button(t("Envoyer à ", "Send to ") + name, () => {
          menu.hidePopover();
          addContext(agent, t("Sélection du terminal", "Terminal selection") + "\n\n" + selection.slice(0, 16000));
        })));
      menu.replaceChildren(...actions);
      if (!menu.matches(":popover-open")) menu.showPopover();
      menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth)) + "px";
      menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight)) + "px";
      actions[0]?.focus();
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
    record.lifetime.abort();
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
    jsonButton.disabled = !terminals.has(id);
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
    await pasteText(shell, command);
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
