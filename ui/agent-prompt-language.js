import { interfaceLanguage, t } from "./i18n.js";
import german from "./agent-prompts-de.js";
import spanish from "./agent-prompts-es.js";

export const agentLanguageKey = "vslight.agentLanguage";
export const agentLanguageNames = { follow: "", fr: "Français", en: "English", de: "Deutsch", es: "Español" };

export function agentLanguagePreference() {
  try {
    const saved = localStorage.getItem(agentLanguageKey);
    if (Object.hasOwn(agentLanguageNames, saved)) return saved;
  } catch { /* Follow the interface when storage is unavailable. */ }
  return "follow";
}

export function agentPromptLanguage() {
  const preference = agentLanguagePreference();
  const language = preference === "follow" ? interfaceLanguage() : preference;
  const catalog = language === "de" ? german : language === "es" ? spanish : undefined;
  const text = (fr, en) => language === "fr" ? fr : catalog?.[fr] ?? en;
  const reply = {
    fr: "Réponds en français, sauf si l’utilisateur demande explicitement une autre langue.",
    en: "Reply in English unless the user explicitly requests another language.",
    de: "Antworte auf Deutsch, sofern der Nutzer nicht ausdrücklich eine andere Sprache wünscht.",
    es: "Responde en español, salvo que el usuario pida expresamente otro idioma.",
  }[language];
  return { text, reply };
}

export function initAgentLanguagePreference() {
  const settings = document.querySelector("#profiles-menu .settings-card");
  if (!settings) return;
  const label = document.createElement("label");
  label.className = "settings-wide";
  const caption = document.createTextNode("");
  const select = document.createElement("select");
  select.id = "agent-prompt-language";
  for (const [code, name] of Object.entries(agentLanguageNames)) {
    const option = new Option(name, code);
    if (code !== "follow") option.lang = code;
    select.append(option);
  }
  const render = () => {
    caption.data = t("Langue des agents");
    select.options[0].textContent = t("Suivre la langue de l’interface");
    select.value = agentLanguagePreference();
  };
  select.addEventListener("change", () => {
    try { localStorage.setItem(agentLanguageKey, select.value); }
    catch { render(); }
  });
  document.addEventListener("vslight:languagechange", render);
  window.addEventListener("storage", (event) => {
    if (event.key === agentLanguageKey || event.key === null) render();
  });
  label.append(caption, select);
  settings.insertBefore(label, settings.querySelector("#ui-language")?.closest("label")?.nextSibling ?? null);
  render();
}
