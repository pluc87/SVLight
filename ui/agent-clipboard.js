import { button, report, status } from "./dom.js";
import { t } from "./i18n.js";
import { actionPopover, bindContextMenu } from "./action-popover.js";
import { fieldSnapshot, replaceFieldSelection, selectionText, setMenuFieldScope, workspaceMenuTrusted } from "./context-menus.js";

const codeBlock = "pre > code:not(.language-mermaid)";
const agentAnswer = (message) => !message.matches(".user, .tool, .activity, .error");
const pasteShape = "M9 4H5v16h14V4h-4M9 3h6v4H9z";

export function agentClipboard({ api, log, prompt, name, scope, fullTranscript, signal, pasteCommand }) {
  const menu = actionPopover();
  setMenuFieldScope(prompt, scope);
  const title = () => t("Actions de la conversation");
  const toolbar = button("⋯", () => show(toolbar), "icon composer-tool", title());
  toolbar.setAttribute("aria-expanded", "false");
  const copyShape = "M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM16 5V4H6a2 2 0 0 0-2 2v10h1";
  const all = icon("Copier la conversation", copyShape, async () => copy(fullTranscript && scope() ? await fullTranscript() : transcript()));
  all.disabled = !navigator.clipboard?.writeText;
  const composer = prompt.closest("form")?.querySelector(".composer-actions");
  if (composer) {
    const copyPrompt = icon("Copier le prompt", copyShape,
      () => copy(prompt.value.slice(prompt.selectionStart, prompt.selectionEnd) || prompt.value));
    const pastePrompt = icon("Coller dans le prompt", pasteShape,
      () => insert(() => navigator.clipboard.readText()));
    const tools = document.createElement("div");
    tools.className = "composer-clipboard";
    tools.append(copyPrompt, pastePrompt, all, toolbar);
    composer.querySelector('[type="submit"]').before(tools);
    pastePrompt.disabled = !navigator.clipboard?.readText;
    copyPrompt.disabled = !navigator.clipboard?.writeText;
  }

  function icon(label, path, action) {
    const control = button("", () => Promise.resolve().then(action).catch(report), "icon composer-tool", t(label));
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    const shape = document.createElementNS(ns, "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    shape.setAttribute("d", path);
    svg.append(shape);
    control.append(svg);
    return control;
  }

  function addMessageCopy(message) {
    if (!message.matches(".message:not(.tool, .activity, .error)") ||
        message.querySelector(":scope > .message-copy") || !navigator.clipboard?.writeText || !message.textContent.trim()) return;
    const actions = document.createElement("div");
    actions.className = "message-copy";
    actions.append(icon("Copier le message", copyShape, () => copy(textOf(message))));
    message.append(actions);
  }

  function addCommandActions(message) {
    if (!agentAnswer(message)) return;
    for (const code of message.querySelectorAll(codeBlock)) {
      const block = code.parentElement;
      if (block.nextElementSibling?.classList.contains("shell-command-action")) continue;
      const actions = document.createElement("div");
      actions.className = "shell-command-action";
      const copyCode = icon("Copier le bloc", copyShape, () => copy(code.textContent));
      copyCode.dataset.label = "Copier le bloc";
      copyCode.disabled = !navigator.clipboard?.writeText;
      actions.append(copyCode);
      if (pasteCommand) {
        const paste = icon("Coller dans le terminal", pasteShape, () => {
          if (workspaceMenuTrusted() && visible(code)) return pasteCommand(code.textContent);
        });
        paste.dataset.label = "Coller dans le terminal";
        actions.append(paste);
      }
      block.after(actions);
    }
  }

  const observer = new MutationObserver((records) => {
    const pending = new Set();
    for (const { target, addedNodes } of records) {
      const owner = target.closest?.(".message");
      if (owner) pending.add(owner);
      for (const node of addedNodes) if (node.matches?.(".message")) pending.add(node);
    }
    for (const message of pending) if (log.contains(message)) {
      addMessageCopy(message);
      addCommandActions(message);
    }
  });
  observer.observe(log, { childList: true, subtree: true });

  const visible = (node) => node.isConnected && node.getClientRects().length > 0;
  const textOf = (node) => node.innerText.trim();
  const messages = () => [...log.querySelectorAll(".message")].filter(visible);
  async function copy(text) {
    if (!text.trim()) return;
    await navigator.clipboard.writeText(text);
    status(t("Copié dans le presse-papiers."));
  }

  async function insert(readText) {
    if (!visible(prompt) || prompt.readOnly || prompt.disabled) return;
    const snapshot = fieldSnapshot(prompt);
    snapshot.restore();
    const text = await readText();
    if (!text) return;
    if (!replaceFieldSelection(prompt, snapshot, text)) {
      throw Error(t("Le prompt a changé pendant la lecture du presse-papiers."));
    }
  }

  function transcript(markdown = false) {
    return messages().map((message) => {
      const text = textOf(message);
      if (!text) return "";
      const author = message.classList.contains("user") ? t("Toi")
        : message.matches(".tool, .activity, .error") ? t("Activité") : name;
      return markdown ? "## " + author + "\n\n" + text : author + "\n" + text;
    }).filter(Boolean).join("\n\n");
  }

  async function exportMarkdown(content) {
    const text = "# " + name + "\n\n" + content + "\n";
    const date = new Date().toISOString().slice(0, 10);
    const result = await api("session/export", { date, text });
    status(result.name);
  }

  function show(control, message, pointer, code) {
    const clipboard = navigator.clipboard;
    const actions = [];
    const thread = scope();
    const currentMessage = () => scope() === thread && visible(message);
    const paste = (text) => [t("Coller dans le terminal"), () => {
      if (currentMessage() && workspaceMenuTrusted()) return pasteCommand(text);
    }];
    if (message) {
      const selected = selectionText(message);
      if (selected) {
        const text = selected;
        actions.push([t("Copier la sélection"), () => copy(text), Boolean(clipboard?.writeText)]);
        if (pasteCommand && workspaceMenuTrusted() && agentAnswer(message)) {
          actions.push(paste(text));
        }
      } else if (code && agentAnswer(message)) {
        const text = code.textContent;
        actions.push([t("Copier le bloc"), () => copy(text), Boolean(clipboard?.writeText)]);
        if (pasteCommand && workspaceMenuTrusted()) actions.push(paste(text));
      }
      actions.push([t("Copier le message"), () => copy(textOf(message)), Boolean(clipboard?.writeText && textOf(message))]);
      actions.push([t("Insérer ce message dans le prompt"), () => {
        if (currentMessage()) return insert(() => textOf(message));
      }, visible(prompt) && !prompt.readOnly && !prompt.disabled]);
    }
    const conversation = [
      [t("Copier le prompt"), () => copy(prompt.value), Boolean(clipboard?.writeText && visible(prompt) && prompt.value.trim())],
      [t("Coller dans le prompt"), () => insert(() => clipboard.readText()), Boolean(clipboard?.readText && visible(prompt))],
      [t("Copier la discussion affichée"), () => copy(transcript()), Boolean(clipboard?.writeText && messages().length)],
      [t("Exporter la discussion affichée en Markdown"), () => exportMarkdown(transcript(true)), Boolean(messages().length)],
    ];
    if (fullTranscript && scope()) conversation.push(
      [t("Copier la conversation"), async () => copy(await fullTranscript()), Boolean(clipboard?.writeText)],
      [t("Exporter l’historique du fil en Markdown"), async () => exportMarkdown(await fullTranscript()), true],
    );
    if (message) actions.push(null, [title(), conversation]);
    else actions.push(...conversation);
    menu.open(control, title(), actions, pointer);
  }

  function messageMenu(event) {
    if (event.target.closest("a.web-link, .path-link, .markdown-fragment, textarea, input, select")) return;
    const message = event.target.closest(".message");
    if (!message) return;
    event.preventDefault();
    show(event.target, message, event, event.target.closest(codeBlock));
  }
  bindContextMenu(log, messageMenu, { signal });
  document.addEventListener("vslight:languagechange", () => {
    toolbar.title = toolbar.ariaLabel = title();
    for (const control of log.querySelectorAll(".shell-command-action button[data-label]")) {
      control.title = control.ariaLabel = t(control.dataset.label);
    }
  }, { signal });
  signal?.addEventListener("abort", () => { observer.disconnect(); menu.dispose(); }, { once: true });
}
