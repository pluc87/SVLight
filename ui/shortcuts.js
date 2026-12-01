import { $, element, report } from "./dom.js";
import { t } from "./i18n.js";

const defaults = {
  save: ["Enregistrer", "Mod-s"], quickOpen: ["Ouverture rapide", "Mod-p"],
  commands: ["Palette de commandes", "Mod-Shift-p"], search: ["Recherche", "Mod-Shift-f"], problems: ["Problèmes", "Mod-Shift-m"],
  reopen: ["Réouvrir le dernier onglet fermé", "Mod-Shift-t"], wordWrap: ["Retour à la ligne", "Alt-z"],
  agents: ["Afficher les agents", "Mod-Alt-b"], markdown: ["Aperçu Markdown", "Mod-Shift-v"],
  occurrence: ["Occurrence suivante", "Mod-d"], allOccurrences: ["Toutes les occurrences", "Mod-Shift-l"],
  gotoLine: ["Aller à la ligne", "Mod-g"],
  newDraft: ["Nouveau fichier vierge", "Mod-n"], newWindow: ["Nouvelle fenêtre", "Mod-Shift-n"],
  closeWindow: ["Fermer la fenêtre", "Mod-Shift-w"], closeTab: ["Fermer l’onglet actif", "Mod-F4"],
  closeAll: ["Fermer tous les onglets", "Mod-k Mod-w"], nextTab: ["Onglet suivant", "Mod-PageDown"],
  previousTab: ["Onglet précédent", "Mod-PageUp"], saveAll: ["Enregistrer tout", "Mod-k s"],
  openFolder: ["Ouvrir un dossier", "Mod-k Mod-o"], shortcuts: ["Raccourcis clavier…", "Mod-k Mod-s"],
  explorer: ["Explorateur", "Mod-Shift-e"], sourceControl: ["Afficher Git", "Mod-Shift-g"],
  sideBar: ["Basculer la barre latérale", "Mod-b"], terminal: ["Basculer le terminal", "Mod-`"],
  newTerminal: ["Nouveau terminal", "Mod-Shift-`"], split: ["Scinder l’affichage", "Mod-\\"],
  moveUp: ["Déplacer la ligne vers le haut", "Alt-ArrowUp"], moveDown: ["Déplacer la ligne vers le bas", "Alt-ArrowDown"],
  copyUp: ["Dupliquer la ligne vers le haut", "Alt-Shift-ArrowUp"], copyDown: ["Dupliquer la ligne vers le bas", "Alt-Shift-ArrowDown"],
  cursorUp: ["Ajouter un curseur au-dessus", "Mod-Alt-ArrowUp"], cursorDown: ["Ajouter un curseur en dessous", "Mod-Alt-ArrowDown"],
  deleteLine: ["Supprimer la ligne", "Mod-Shift-k"], insertBelow: ["Insérer une ligne en dessous", "Mod-Enter"],
  insertAbove: ["Insérer une ligne au-dessus", "Mod-Shift-Enter"], selectLine: ["Sélectionner la ligne", "Mod-l"],
  lineComment: ["Basculer le commentaire de ligne", "Mod-/"], blockComment: ["Basculer le commentaire de bloc", "Alt-Shift-a"],
  matchingBracket: ["Aller au crochet correspondant", "Mod-Shift-\\"],
  foldAll: ["Replier tout", "Mod-k Mod-0"], unfoldAll: ["Déplier tout", "Mod-k Mod-j"],
  fold: ["Replier", "Mod-Shift-["], unfold: ["Déplier", "Mod-Shift-]"],
  find: ["Rechercher dans le fichier", "Mod-f"], replace: ["Remplacer dans le fichier", "Mod-h"],
  definition: ["Aller à la définition", "F12"], implementation: ["Aller à l’implémentation", "Mod-F12"],
  references: ["Afficher les références", "Shift-F12"], symbols: ["Symboles du fichier", "Mod-Shift-o"],
};
const modifiers = ["mod", "alt", "shift"];
const named = new Map(["Enter", "ArrowUp", "ArrowDown", "PageUp", "PageDown", ...Array.from({ length: 12 }, (_, i) => "F" + (i + 1))]
  .map((key) => [key.toLowerCase(), key]));
let bindings = {};

function normalize(text) {
  const strokes = text.trim().toLowerCase().split(/\s+/);
  if (strokes.length > 2) return null;
  const parsed = strokes.map((stroke, index) => {
    const parts = stroke.split("-");
    const last = parts.pop();
    const key = named.get(last) || (/^[a-z0-9/\\`\[\]]$/.test(last) ? last : "");
    if (!key || !parts.length && index === 0 && !/^F\d+$/.test(key) ||
        new Set(parts).size !== parts.length || !parts.every((part) => modifiers.includes(part))) return null;
    const label = { mod: "Mod", alt: "Alt", shift: "Shift" };
    return [...modifiers.filter((part) => parts.includes(part)).map((part) => label[part]), key].join("-");
  });
  return parsed.every(Boolean) ? parsed.join(" ") : null;
}

export function shortcut(id) {
  const value = bindings?.[id];
  return (typeof value === "string" ? normalize(value) : null) ?? defaults[id][1];
}

export const editorShortcutIds = ["occurrence", "allOccurrences", "gotoLine", "moveUp", "moveDown", "copyUp", "copyDown",
  "cursorUp", "cursorDown", "deleteLine", "insertAbove", "insertBelow", "lineComment", "blockComment", "matchingBracket",
  "fold", "unfold", "find", "replace", "definition", "implementation", "references", "symbols", "selectLine"];
function matchesStroke(event, stroke) {
  if (event.isComposing) return false;
  const binding = stroke.toLowerCase().split("-");
  const key = binding.pop();
  const physical = /^[a-z]$/.test(key) ? "Key" + key.toUpperCase() : /^\d$/.test(key) ? "Digit" + key :
    ({ "`": "Backquote", "\\": "Backslash", "/": "Slash", "[": "BracketLeft", "]": "BracketRight" })[key];
  return ((physical && event.code === physical) || event.key?.toLowerCase() === key) &&
    Boolean(event.metaKey || event.ctrlKey) === binding.includes("mod") &&
    event.altKey === binding.includes("alt") && event.shiftKey === binding.includes("shift");
}

export function bindShortcuts(actions) {
  let pending = [];
  let deadline = 0;
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]") ||
        ["Control", "Alt", "Meta", "Shift", "AltGraph"].includes(event.key)) return;
    const inTerminal = Boolean(event.target.closest(".xterm"));
    const available = ([, allowed, terminal]) => (!inTerminal || terminal) && (!allowed || allowed(event));
    if (pending.length && performance.now() <= deadline) {
      const match = pending.find(([, next, action]) => matchesStroke(event, next) && available(action));
      pending = [];
      if (match) return run(event, match[2][0]);
    }
    pending = [];
    if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !/^F\d+$/.test(event.key)) return;
    for (const [id, action] of Object.entries(actions)) {
      if (!available(action)) continue;
      const [first, second] = shortcut(id).split(" ");
      if (!matchesStroke(event, first)) continue;
      if (!second) return run(event, action[0]);
      pending.push([id, second, action]);
    }
    if (pending.length) {
      event.preventDefault();
      event.stopPropagation();
      deadline = performance.now() + 1500;
    }
  }, { capture: true });

  function run(event, action) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) Promise.resolve().then(action).catch(report);
  }
}

export function initShortcuts(api) {
  const dialog = $("shortcuts-dialog");
  const form = $("shortcuts-form");
  const error = $("shortcuts-error");
  const fields = new Map();
  const filter = $("shortcuts-filter");
  filter.oninput = () => {
    const text = filter.value.trim().toLowerCase();
    for (const input of fields.values()) {
      const row = input.closest("label");
      row.hidden = !((row.textContent + " " + input.value).toLowerCase().includes(text));
    }
  };
  async function load() {
    try { bindings = await api("profile/shortcuts/read", {}); }
    catch (failure) { report(failure); }
    document.dispatchEvent(new Event("vslight:shortcutschange"));
  }
  $("shortcuts-open").onclick = () => {
    $("profiles-menu").open = false;
    if (document.querySelector("dialog[open]")) return;
    error.textContent = "";
    filter.value = "";
    fields.clear();
    $("shortcuts-bindings").replaceChildren(...Object.entries(defaults).map(([id, [label]]) => {
      const row = element("label", t(label));
      const input = element("input");
      input.value = shortcut(id);
      input.maxLength = 48;
      input.placeholder = defaults[id][1];
      input.spellcheck = false;
      input.onkeydown = (event) => {
        const now = performance.now();
        const waiting = input.captureUntil > now && !input.value.includes(" ");
        if (!waiting && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !/^F\d+$/.test(event.key)) return;
        const parts = [];
        if (event.ctrlKey || event.metaKey) parts.push("Mod");
        if (event.altKey) parts.push("Alt");
        if (event.shiftKey) parts.push("Shift");
        parts.push(event.key);
        const key = normalize((waiting ? input.value + " " : "") + parts.join("-"));
        if (key) {
          event.preventDefault();
          input.value = key;
          input.captureUntil = waiting ? 0 : now + 850;
        }
      };
      fields.set(id, input);
      row.append(input);
      return row;
    }));
    dialog.showModal();
  };
  $("shortcuts-cancel").onclick = () => dialog.close();
  $("shortcuts-reset").onclick = () => { for (const [id, input] of fields) input.value = defaults[id][1]; };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const next = {};
    const used = new Set();
    try {
      for (const [id, input] of fields) {
        const value = input.value.trim() ? normalize(input.value) : defaults[id][1];
        if (!value) throw Error(t("Combinaison attendue, par exemple Mod-Shift-M ou Mod-k Mod-s."));
        if ([...used].some((key) => key === value || key.startsWith(value + " ") || value.startsWith(key + " "))) {
          throw Error(t("Deux commandes utilisent le même raccourci."));
        }
        used.add(value);
        if (value !== defaults[id][1]) next[id] = value;
      }
      $("shortcuts-submit").disabled = true;
      await api("profile/shortcuts/save", { bindings: next });
      bindings = next;
      document.dispatchEvent(new Event("vslight:shortcutschange"));
      dialog.close();
    } catch (failure) { error.textContent = failure.message; }
    finally { $("shortcuts-submit").disabled = false; }
  };
  return { load };
}
