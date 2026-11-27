import { $, element, report } from "./dom.js";
import { t } from "./i18n.js";

const defaults = {
  save: ["Enregistrer", "Mod-s"], quickOpen: ["Ouverture rapide", "Mod-p"],
  commands: ["Palette de commandes", "Mod-Shift-p"], search: ["Recherche", "Mod-Shift-f"], problems: ["Problèmes", "Mod-Shift-m"],
  reopen: ["Réouvrir le dernier onglet fermé", "Mod-Shift-t"], wordWrap: ["Retour à la ligne", "Alt-z"],
  agents: ["Afficher les agents", "Mod-Alt-b"], markdown: ["Aperçu Markdown", "Mod-Shift-v"],
  occurrence: ["Occurrence suivante", "Mod-d"], allOccurrences: ["Toutes les occurrences", "Mod-Shift-l"],
  gotoLine: ["Aller à la ligne", "Mod-g"],
};
const modifiers = ["mod", "alt", "shift"];
let bindings = {};

function normalize(text) {
  const parts = text.trim().toLowerCase().split("-");
  const key = parts.pop();
  if (!/^[a-z]$/.test(key) || !parts.length || new Set(parts).size !== parts.length ||
      !parts.every((part) => modifiers.includes(part))) return null;
  const label = { mod: "Mod", alt: "Alt", shift: "Shift" };
  return [...modifiers.filter((part) => parts.includes(part)).map((part) => label[part]), key].join("-");
}

export function shortcut(id) {
  const value = bindings?.[id];
  return (typeof value === "string" ? normalize(value) : null) ?? defaults[id][1];
}

export function matchesShortcut(event, id) {
  if (event.isComposing) return false;
  const binding = shortcut(id).toLowerCase().split("-");
  const key = binding.pop();
  return (event.code === "Key" + key.toUpperCase() || event.key?.toLowerCase() === key) &&
    Boolean(event.metaKey || event.ctrlKey) === binding.includes("mod") &&
    event.altKey === binding.includes("alt") && event.shiftKey === binding.includes("shift");
}

export function initShortcuts(api) {
  const dialog = $("shortcuts-dialog");
  const form = $("shortcuts-form");
  const error = $("shortcuts-error");
  const fields = new Map();
  async function load() {
    try { bindings = await api("profile/shortcuts/read", {}); }
    catch (failure) { report(failure); }
    document.dispatchEvent(new Event("vslight:shortcutschange"));
  }
  $("shortcuts-open").onclick = () => {
    $("profiles-menu").open = false;
    if (document.querySelector("dialog[open]")) return;
    error.textContent = "";
    fields.clear();
    $("shortcuts-bindings").replaceChildren(...Object.entries(defaults).map(([id, [label]]) => {
      const row = element("label", t(label));
      const input = element("input");
      input.value = shortcut(id);
      input.maxLength = 24;
      input.placeholder = defaults[id][1];
      input.spellcheck = false;
      input.onkeydown = (event) => {
        if (!event.ctrlKey && !event.metaKey && !event.altKey) return;
        const parts = [];
        if (event.ctrlKey || event.metaKey) parts.push("Mod");
        if (event.altKey) parts.push("Alt");
        if (event.shiftKey) parts.push("Shift");
        parts.push(event.key);
        const key = normalize(parts.join("-"));
        if (key) { event.preventDefault(); input.value = key; }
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
        if (!value) throw Error(t("Combinaison attendue, par exemple Mod-Shift-M ou Alt-Z."));
        if (used.has(value)) throw Error(t("Deux commandes utilisent le même raccourci."));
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
