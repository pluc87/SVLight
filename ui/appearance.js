import { $ } from "./dom.js";

const key = "vslight.theme";
let preferences = { theme: "dark", accent: "mint", secrets: false };

export const secretsEnabled = () => preferences.secrets;

export function terminalTheme() {
  const style = getComputedStyle(document.documentElement);
  return { background: style.getPropertyValue("--bg").trim(),
    foreground: style.getPropertyValue("--text").trim(), cursor: style.getPropertyValue("--accent").trim() };
}

export function initAppearance() {
  const theme = $("appearance-theme");
  const accent = $("appearance-accent");
  const secrets = $("appearance-secrets");
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "{}");
    if (["light", "dark"].includes(saved.theme)) theme.value = saved.theme;
    if (["mint", "blue", "violet", "amber"].includes(saved.accent)) accent.value = saved.accent;
    secrets.checked = saved.secrets === true;
  } catch {}
  function render() {
    preferences = { theme: theme.value, accent: accent.value, secrets: secrets.checked };
    document.documentElement.dataset.theme = preferences.theme;
    document.documentElement.dataset.accent = preferences.accent;
    document.dispatchEvent(new Event("vslight:appearancechange"));
  }
  for (const control of [theme, accent, secrets]) control.onchange = () => {
    render();
    try { localStorage.setItem(key, JSON.stringify(preferences)); } catch {}
  };
  render();
}
