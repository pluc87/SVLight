import { actionPopover, bindContextMenu, dismissActionMenu, isContextKey } from "./action-popover.js";
import { status } from "./dom.js";
import { t } from "./i18n.js";
import { shortcut } from "./shortcuts.js";

const fields = "textarea, input:not([type]), input:is([type=text], [type=search], [type=url], [type=tel], [type=password])";
const surfaces = "#markdown-preview, #git-review-summary, #diff, .statusbar";
const fieldScopes = new WeakMap();

export function workspaceMenuTrusted() {
  return document.getElementById("workspace-trust")?.hidden === false &&
    document.getElementById("workspace-restricted")?.hidden === true;
}

export function setMenuFieldScope(field, scope) {
  fieldScopes.set(field, scope);
}

export function menuShortcut(binding) {
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  return binding.split(" ").map((stroke) => stroke.split("-").map((key) => ({
    Mod: apple ? "Cmd" : "Ctrl", Shift: t("Maj", "Shift"),
  })[key] || (key.length === 1 ? key.toUpperCase() : key)).join("+")).join(" ");
}

export const configuredShortcut = (id) => menuShortcut(shortcut(id));
export const redoShortcut = () => menuShortcut(/Mac|iPhone|iPad/.test(navigator.platform) ? "Mod-Shift-z" : "Mod-y");

export function selectionText(node) {
  const selection = node.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.getRangeAt(0).intersectsNode(node)) return "";
  return selection.toString();
}

export async function copyMenuText(text) {
  if (!text) return;
  await navigator.clipboard.writeText(text);
  status(t("Copié dans le presse-papiers."));
}

export function copyMenuAction(label, text) {
  return [label, () => copyMenuText(text), Boolean(text && navigator.clipboard?.writeText)];
}

function focusField(field, start, end, direction) {
  field.focus({ preventScroll: true });
  field.setSelectionRange(start, end, direction);
}

export function fieldSnapshot(field, scope = fieldScopes.get(field)) {
  const { value, selectionStart: start, selectionEnd: end, selectionDirection: direction } = field;
  const token = scope?.();
  return {
    value, start, end,
    restore: () => focusField(field, start, end, direction),
    current: () => field.isConnected && field.getClientRects().length > 0 &&
      scope?.() === token && field.value === value &&
      field.selectionStart === start && field.selectionEnd === end,
  };
}

export function replaceFieldSelection(field, snapshot, text) {
  if (field.ownerDocument.activeElement !== field || !snapshot.current() || field.readOnly || field.disabled) return false;
  let allowed = field.maxLength < 0 ? text : text.slice(0,
    Math.max(0, field.maxLength - snapshot.value.length + snapshot.end - snapshot.start));
  if (allowed.length < text.length) allowed = allowed.replace(/[\uD800-\uDBFF]$/, "");
  if (text && !allowed) return true;
  // Browser editing commands keep the field's native undo history and emit input.
  const doc = field.ownerDocument;
  return doc.execCommand(allowed ? "insertText" : "delete", false, allowed);
}

function fieldMenu(menu, field, event) {
  if (field.disabled) return;
  const snapshot = fieldSnapshot(field);
  const { value, start, end } = snapshot;
  const doc = field.ownerDocument;
  const write = !field.readOnly;
  const selection = field.type !== "password" && end > start ? value.slice(start, end) : "";
  const clipboard = navigator.clipboard;
  const run = (command) => () => doc.execCommand(command);
  const historyAvailable = (command) => write && (doc.activeElement !== field || doc.queryCommandEnabled(command));
  const guard = () => {
    if (!snapshot.current() || doc.activeElement !== field) throw Error(t(
      "Le champ a changé pendant la lecture du presse-papiers.", "The field changed while reading the clipboard."));
  };
  menu.open(field, t("Modifier le texte", "Edit text"), [
    [t("Annuler", "Undo"), run("undo"), historyAvailable("undo"), false, menuShortcut("Mod-z")],
    [t("Rétablir"), run("redo"), historyAvailable("redo"), false, redoShortcut()],
    null,
    [t("Couper"), async () => {
      await copyMenuText(selection);
      guard();
      replaceFieldSelection(field, snapshot, "");
    }, Boolean(write && selection && clipboard?.writeText), false, menuShortcut("Mod-x")],
    [...copyMenuAction(t("Copier"), selection), false, menuShortcut("Mod-c")],
    [t("Coller"), async () => {
      const text = await clipboard.readText();
      if (!text) return;
      guard();
      replaceFieldSelection(field, snapshot, text);
    }, Boolean(write && clipboard?.readText), false, menuShortcut("Mod-v")],
    [t("Tout sélectionner"), () => field.select(), Boolean(value), false, menuShortcut("Mod-a")],
  ], event, { focus: snapshot.restore });
}

export function bindSurfaceMenus({ trusted }) {
  const menu = actionPopover();
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || !isContextKey(event)) return;
    const host = event.target.closest?.(".terminal-host");
    if (!host || !event.target.closest(".xterm")) return;
    // xterm consumes function keys before they reach a bubbling listener.
    event.preventDefault();
    event.stopPropagation();
    const { left, top } = host.getBoundingClientRect();
    event.target.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, clientX: left - 1, clientY: top - 1,
    }));
  }, { capture: true });

  bindContextMenu(document, (event) => {
    const target = event.target;
    if (!target.closest) return;
    if (target.closest(".terminal-host")) {
      event.preventDefault();
      return;
    }

    event.preventDefault();
    // The Menu key can fire another contextmenu on the focused action at keyup.
    if (target.closest(".vslight-action-menu, #terminal-selection-menu")) return;
    dismissActionMenu();
    document.querySelector("#terminal-selection-menu:popover-open")?.hidePopover();
    const field = target.closest(fields);
    if (field) return fieldMenu(menu, field, event);
    if (event.type === "keydown") {
      const tab = target.closest(".conversation-tabs .session-tab");
      if (tab?.oncontextmenu) {
        tab.oncontextmenu(event);
        return;
      }
    }

    const surface = target.closest(surfaces);
    const reference = target.closest(".path-link, .markdown-fragment");
    if (reference) {
      const text = selectionText(reference);
      const ref = reference.classList.contains("path-link") ? reference.title : reference.getAttribute("href");
      const actions = [
        ...(text ? [copyMenuAction(t("Copier la sélection"), text)] : []),
        [reference.classList.contains("path-link") ? t("Ouvrir dans SVLight") : t("Ouvrir le lien", "Open link"),
          () => reference.click()],
        ...(trusted() && reference.openOutside ? [[t("Ouvrir hors de SVLight"), () => reference.openOutside()]] : []),
        copyMenuAction(t("Copier la référence", "Copy reference"), ref),
      ];
      menu.open(reference, t("Actions du lien", "Link actions"), actions, event);
      return;
    }
    if (!surface) return;
    const actions = [];
    const selected = selectionText(surface);
    if (selected) actions.push(copyMenuAction(t("Copier la sélection"), selected));
    if (surface.matches(".statusbar")) {
      const control = target.closest("button:enabled");
      if (control?.matches("#status-eol, #status-encoding, #status-indent")) return control.click();
      if (control?.matches("#line-wrap, #status-position, #status-diagnostics, #status-minimap")) {
        const binding = { "line-wrap": "wordWrap", "status-position": "gotoLine", "status-diagnostics": "problems" }[control.id];
        actions.push([control.ariaLabel || control.title, () => control.click(), true, false,
          binding && configuredShortcut(binding)]);
      }
      const info = target.closest("output, .status-context > span");
      if (!selected && info?.textContent.trim()) actions.push(copyMenuAction(t("Copier"), info.textContent.trim()));
    } else {
      const block = target.closest("pre > code, .diff-line, .diff-meta, .diff-file, h1, h2, h3, h4, h5, h6, p, li, td, th");
      if (!selected && block && surface.contains(block)) {
        actions.push(copyMenuAction(t(block.matches("pre > code") ? "Copier le bloc" : "Copier"),
          block.querySelector("code")?.textContent ?? block.textContent));
      }
      const gitLink = target.closest(".git-review-order button");
      if (gitLink) {
        if (trusted()) actions.push([t("Afficher le diff du fichier", "Show file diff"), () => {
          if (trusted()) gitLink.click();
        }]);
        actions.push(copyMenuAction(t("Copier la référence", "Copy reference"), gitLink.textContent));
      }
      if (!actions.length && target === surface && surface.matches("#git-review-summary")) {
        const heading = surface.querySelector("h2")?.textContent;
        if (heading) actions.push(copyMenuAction(t("Copier"), heading));
      }
    }
    if (actions.length) menu.open(target, t("Actions contextuelles", "Context actions"), actions, event);
  });
}
