import { button, status } from "./dom.js";
import { t } from "./i18n.js";
import { actionPopover } from "./action-popover.js";

export function agentClipboard({ bar, log, prompt, name, scope }) {
  const menu = actionPopover();
  const title = () => t("Actions de la conversation");
  const toolbar = button("⋯", () => show(toolbar), "session-icon", title());
  toolbar.setAttribute("aria-expanded", "false");
  bar.append(toolbar);

  const visible = (node) => node.isConnected && node.getClientRects().length > 0;
  const textOf = (node) => node.innerText.trim();
  const messages = () => [...log.querySelectorAll(".message")].filter(visible);
  async function copy(text) {
    if (!text.trim()) return;
    await navigator.clipboard.writeText(text);
    status(t("Copié dans le presse-papiers."));
  }

  async function insert(readText) {
    const value = prompt.value;
    const thread = scope();
    const start = prompt.selectionStart;
    const end = prompt.selectionEnd;
    const text = await readText();
    if (!text) return;
    if (!visible(prompt) || scope() !== thread || prompt.value !== value) {
      throw Error(t("Le prompt a changé pendant la lecture du presse-papiers."));
    }
    prompt.setRangeText(text, start, end, "end");
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
    prompt.focus();
  }

  function transcript() {
    return messages().map((message) => {
      const text = textOf(message);
      if (!text) return "";
      const author = message.classList.contains("user") ? t("Toi")
        : message.matches(".tool, .activity, .error") ? t("Activité") : name;
      return author + "\n" + text;
    }).filter(Boolean).join("\n\n");
  }

  function show(control, message, pointer) {
    const clipboard = navigator.clipboard;
    const actions = [];
    if (message) {
      const selection = window.getSelection();
      if (selection && message.contains(selection.anchorNode) && message.contains(selection.focusNode) && selection.toString()) {
        const text = selection.toString();
        actions.push([t("Copier la sélection"), () => copy(text), Boolean(clipboard?.writeText)]);
      }
      actions.push([t("Copier le message"), () => copy(textOf(message)), Boolean(clipboard?.writeText && textOf(message))]);
      actions.push([t("Insérer ce message dans le prompt"), () => insert(() => textOf(message)), visible(prompt)]);
    }
    actions.push(
      [t("Copier le prompt"), () => copy(prompt.value), Boolean(clipboard?.writeText && visible(prompt) && prompt.value.trim())],
      [t("Coller dans le prompt"), () => insert(() => clipboard.readText()), Boolean(clipboard?.readText && visible(prompt))],
      [t("Copier la discussion affichée"), () => copy(transcript()), Boolean(clipboard?.writeText && messages().length)],
    );
    menu.open(control, title(), actions, pointer);
  }

  function messageMenu(event) {
    const message = event.target.closest(".message");
    if (!message) return;
    event.preventDefault();
    show(message, message, event);
  }
  log.addEventListener("contextmenu", messageMenu);
  log.addEventListener("keydown", (event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) messageMenu(event);
  });
  document.addEventListener("vslight:languagechange", () => { toolbar.title = toolbar.ariaLabel = title(); });
}
