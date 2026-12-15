import english from "./locale-en.js";

const languages = {
  fr: { name: "Français", locale: "fr-FR" },
  en: { name: "English", locale: "en-US", catalog: english },
  de: { name: "Deutsch", locale: "de-DE", load: () => import("./locale-de.js") },
  es: { name: "Español", locale: "es-ES", load: () => import("./locale-es.js") },
};

const storageKey = "vslight.uiLanguage";
const attributes = ["aria-label", "aria-valuetext", "placeholder", "title"];
const translatedNodes = new WeakMap();

// Observe controls created or refreshed by the older renderers. New views can
// translate their own labels with t() and listen for vslight:languagechange.
const liveChrome = [
  "#sidebar-heading", "#changes", "#rail-agents", "#workspace-trust", "#split-toggle",
  "#split-file", "#profiles-menu", "#agent-tabs", "#agent-chat-mode",
  "#close-agent", "#resume-agent", "#terminal-agent-actions",
  "#thread-run", "#thread-views", "#thread-member-hint", "#thread-existing",
  "#thread-group-members", "#thread-messages",
  "#review-list", "#editor-action-form", "#editor-action-result",
  ...["codex", "vibe", "claude", "opencode", "zcode"].flatMap((agent) => [
    agent === "codex" ? "#toggle-codex" : "#" + agent + "-toggle",
    "#" + agent + "-state", "#" + agent + "-settings",
    "#" + agent + "-settings-summary", "#" + agent + "-terminal-mode",
    "#" + agent + "-history-results",
  ]),
  "#codex-options", "#history-results",
  ".composer-permissions",
];

const opaqueContent = [
  "script", "style", "#status", "#files", "#recent-workspaces", "#project-search-results", "#breadcrumb",
  "#markdown-preview", "#diff", ".tree-row", ".change-main", ".tab", ".terminal-host",
  ".cm-content", ".cm-gutters", ".cm-announced", "#symbol-locations",
  ".message", ".history-row", ".session-tab > :first-child", "#editor-action-tabs",
  ".editor-answer", ".editor-question", ".review-location", ".review-preview",
  "#thread-group", ".linked-member > :first-child", ".linked-note-title",
  ".linked-note-body", ".subagent-panel details", "[data-i18n-content]",
].join(",");

const userOption = "option[value]:not([value=''])";
const staticOptions = "#profiles-agent, #editor-action-agent, #codex-reviewer, #ui-language, #appearance-theme, #appearance-accent, #restore-projects, #restore-agents, #update-mode, [data-zcode-modes]";
const agentName = "(Codex|Vibe|Mistral Vibe|Claude Code|OpenCode|ZCode)";
const agentLabels = [
  ["Démarrer " + agentName, "Start $1"],
  ["Arrêter " + agentName, "Stop $1"],
  ["Nouveau fil " + agentName, "New $1 thread"],
  ["Historique " + agentName + " du dossier", "$1 folder history"],
  ["Historique " + agentName, "$1 history"],
  ["Fils " + agentName + " ouverts", "Open $1 threads"],
  ["Écrire à " + agentName + "…", "Write to $1…"],
  ["Message à " + agentName, "Message to $1"],
  ["Modèle " + agentName, "$1 model"],
  ["Vitesse " + agentName, "$1 speed"],
  ["Intensité " + agentName, "$1 effort"],
  ["Autorisations " + agentName, "$1 permissions"],
  ["Mode d’autorisation " + agentName, "$1 permission mode"],
].map(([pattern, value]) => [new RegExp("^" + pattern + "$"), value]);

function readLanguage() {
  try { return supportedLanguage(localStorage.getItem(storageKey)); }
  catch { return "fr"; }
}

function supportedLanguage(value) {
  return Object.hasOwn(languages, value) ? value : "fr";
}

let language = readLanguage();
if (languages[language].load) await loadCatalog(language);
let observer;
let selector;
let preferenceLabel;
let initialized = false;
let languageRequest = 0;

async function loadCatalog(code) {
  const entry = languages[code];
  if (entry.load && !entry.catalog) {
    try { entry.catalog = (await entry.load()).default; }
    catch { entry.catalog = english; }
  }
}

export function uiLocale() {
  return languages[language].locale;
}

export function interfaceLanguage() {
  return language;
}

export function t(french, translation) {
  if (language === "fr") return french;
  const { catalog } = languages[language];
  if (language !== "en" && Object.hasOwn(catalog, french)) return catalog[french];
  return translation ?? (Object.hasOwn(english, french) ? english[french] : french);
}

const backendErrorPatterns = [
  [/^CLI (.+) introuvable\.$/u, "$1 CLI not found."],
  [/^Paramètre invalide : (.+)$/u, "Invalid parameter: $1"],
  [/^La commande (.+) est introuvable\.$/u, "Command not found: $1."],
  [/^Démarrage de Codex : ([\s\S]+)$/u, "Starting Codex: $1"],
  [/^Isolation du processus (ACP|Codex) : ([\s\S]+)$/u, "Isolating the $1 process: $2"],
  [/^Isolation du terminal : ([\s\S]+)$/u, "Isolating the terminal: $1"],
  [/^Délai dépassé pour Codex \((.+)\)\.$/u, "Codex request timed out ($1)."],
  [/^(.+) a quitté avec le statut (.+)\.$/u, "$1 exited with status $2."],
];

export function backendError(text) {
  if (language === "fr") return text;
  const translated = t(text);
  if (translated !== text) return translated;
  for (const [pattern, replacement] of backendErrorPatterns) {
    if (pattern.test(text)) return text.replace(pattern, t(replacement, replacement));
  }
  return text;
}

function protectedNode(element) {
  return !element || element.closest(opaqueContent) ||
    (element.matches(userOption) && !element.parentElement?.matches(staticOptions));
}

function translatedValue(source, element, attribute = "") {
  const label = source.trim();
  if (!label) return source;
  let result = t(label);
  if (language !== "fr" && result === label) {
    if (agentLabels.some(([pattern, replacement]) => {
      if (!pattern.test(label)) return false;
      result = label.replace(pattern, t(replacement, replacement));
      return true;
    })) return source.replace(label, () => result);
    if (element.matches("#agent-tabs [data-agent]") && attribute === "title") {
      result = label.replace(/ · (Actif|Arrêté)$/, (_, state) => " · " + t(state));
    } else if (element.matches("[data-thread-view='members']")) {
      result = label.replace(/^Fils (\(\d+\))$/, t("Fils $1", "Threads $1"));
    } else if (element.matches("#thread-run-state")) {
      result = label.replace(/^(\d+) en attente$/, t("$1 en attente", "$1 pending"));
    } else if (element.matches("#thread-member-hint")) {
      result = label.replace(/^Déjà lié · /, t("Déjà lié", "Already linked") + " · ")
        .replace(/^Fil affiché · /, t("Fil affiché", "Current thread") + " · ");
    } else if (element.matches(".linked-timer small")) {
      result = label.replace(/^Prévue à /, t("Prévue à", "Scheduled for") + " ");
    } else if (element.matches(".linked-timer input") && attribute === "aria-label") {
      result = label.replace(/^Minutes avant relance de /, t("Minutes avant relance de", "Minutes before restarting") + " ");
    } else if (element.matches(".linked-timer button") && attribute === "aria-label") {
      result = label.replace(/^Annuler la relance de /, t("Annuler la relance de", "Cancel restart for") + " ");
    } else if (element.matches(".linked-member button") && attribute === "aria-label") {
      result = label.replace(/^Délier /, t("Délier", "Unlink") + " ");
    } else if (element.closest("#review-list") && attribute === "aria-label") {
      result = label.replace(/^Modifier la note /, t("Modifier la note", "Edit note") + " ");
    } else if (element.matches("#profiles-menu summary") && attribute === "title") {
      result = label.replace(/^Profil : /, t("Profil :", "Profile:") + " ");
    }
  }
  return result === label ? source : source.replace(label, () => result);
}

function translateProperty(node, element, name, value, apply) {
  const translations = translatedNodes.get(node);
  const previous = translations?.get(name);
  const source = previous?.written === value ? previous.original : value;
  const next = translatedValue(source, element, name);
  if (next === source) {
    translations?.delete(name);
  } else {
    const record = translations || new Map();
    record.set(name, { original: source, written: next });
    if (!translations) translatedNodes.set(node, record);
  }
  if (value !== next) apply(next);
}

function localize(node, deep = true) {
  if (node.nodeType === Node.TEXT_NODE) {
    if (!protectedNode(node.parentElement) && !node.parentElement.closest("pre,code")) {
      translateProperty(node, node.parentElement, "", node.data, (value) => { node.data = value; });
    }
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE || protectedNode(node)) return;
  for (const name of attributes) {
    const value = node.getAttribute(name);
    if (value) translateProperty(node, node, name, value, (translation) => node.setAttribute(name, translation));
  }
  if (deep) {
    for (const child of node.childNodes) localize(child);
  }
}

function observeChrome() {
  const roots = [...document.querySelectorAll(liveChrome.join(","))];
  const targets = roots.filter((node) => !roots.some((other) => other !== node && other.contains(node)));
  observer ??= new MutationObserver((records) => {
    // Localize replaced labels as they appear without revisiting entire panes.
    for (const record of records) {
      if (record.type === "childList") {
        for (const node of record.addedNodes) if (node.isConnected) localize(node);
      } else if (record.target.isConnected) localize(record.target, false);
    }
  });
  for (const target of targets) observer.observe(target, {
    attributes: true, attributeFilter: attributes, childList: true, characterData: true, subtree: true,
  });
  const split = document.getElementById("split-host");
  if (split) observer.observe(split, { childList: true });
}

function translateMenu() {
  if (language === "fr") return;
  queueMicrotask(() => document.querySelectorAll(".cm-vslight-menu").forEach((menu) => localize(menu)));
}

function applyLanguage(next) {
  observer?.disconnect();
  language = next;
  document.documentElement.lang = language;
  if (selector) selector.value = language;
  if (preferenceLabel) preferenceLabel.data = t("Langue de l’interface", "Interface language");
  localize(document.body);
  if (language !== "fr") observeChrome();
  document.dispatchEvent(new CustomEvent("vslight:languagechange", { detail: language }));
}

async function changeLanguage(next) {
  const request = ++languageRequest;
  if (languages[next].load && !languages[next].catalog) await loadCatalog(next);
  if (request === languageRequest && next !== language) applyLanguage(next);
}

export function initI18n() {
  if (initialized) return;
  initialized = true;
  const controls = document.querySelector("#profiles-menu .settings-card");
  if (controls) {
    const label = document.createElement("label");
    label.className = "settings-wide";
    preferenceLabel = document.createTextNode("");
    selector = document.createElement("select");
    selector.id = "ui-language";
    for (const [code, { name }] of Object.entries(languages)) {
      const option = new Option(name, code);
      option.lang = code;
      selector.append(option);
    }
    label.append(preferenceLabel, selector);
    controls.prepend(label);
    selector.addEventListener("change", () => {
      const next = supportedLanguage(selector.value);
      try { localStorage.setItem(storageKey, next); } catch { /* Current window can still change language. */ }
      void changeLanguage(next);
    });
  }
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null) {
      const next = readLanguage();
      void changeLanguage(next);
    }
  });
  document.addEventListener("contextmenu", translateMenu, true);
  document.addEventListener("click", (event) => {
    if (event.target.closest?.(".cm-action-bulb")) translateMenu();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey) ||
      (event.key === "." && (event.ctrlKey || event.metaKey))) translateMenu();
  }, true);
  applyLanguage(language);
}
