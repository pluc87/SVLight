import { $, report } from "./dom.js";
import { t } from "./i18n.js";
import { version } from "../package.json";

const key = "vslight.updateMode";
const releases = "https://github.com/pluc87/SVLight/releases";

export function updatePreferences(api, show) {
  const mode = $("update-mode");
  const search = $("check-update");
  const notes = $("release-notes");
  const ask = $("ask-update");
  let allowed = false;
  let pending = false;
  let started = false;
  let message = "";
  const read = () => {
    try {
      const saved = localStorage.getItem(key);
      return ["manual", "ask"].includes(saved) ? saved : "auto";
    } catch { return "auto"; }
  };
  function render() {
    $("app-version").textContent = "SVLight " + version;
    $("update-result").textContent = t(message);
    search.disabled = pending || !allowed;
  }
  async function check(manual) {
    if (!allowed || pending) return;
    ask.hidden = true;
    pending = true;
    message = "Recherche en cours…";
    render();
    try {
      const result = await api("updates/check", { manual });
      if (!allowed) return;
      message = result?.candidate ? "Mise à jour disponible." : manual ? "SVLight est à jour." : "";
      await show(result);
    } catch {
      if (allowed) message = "Vérification impossible. Réessaie plus tard.";
    } finally { pending = false; render(); }
  }
  function applyMode() {
    ask.hidden = !allowed || mode.value !== "ask" || started;
    if (allowed && !started && mode.value === "auto") {
      started = true;
      check(false);
    }
  }
  mode.value = read();
  mode.onchange = () => {
    try { localStorage.setItem(key, mode.value); } catch { /* This window only. */ }
    applyMode();
  };
  window.addEventListener("storage", (event) => {
    if (event.key === key || event.key === null) { mode.value = read(); applyMode(); }
  });
  search.onclick = $("ask-check").onclick = () => { started = true; check(true); };
  $("ask-dismiss").onclick = () => { started = true; ask.hidden = true; };
  notes.onclick = () => api("shell/open-url", { url: releases }).catch(report);
  document.addEventListener("vslight:languagechange", render);
  return (workspace) => {
    allowed = Boolean(workspace?.trusted && workspace.updateChannel);
    notes.disabled = !workspace?.trusted;
    message = !workspace?.trusted ? "Ouvre un dossier de confiance pour vérifier les mises à jour."
      : !allowed ? "Mises à jour manuelles. Utilise les versions GitHub." : "";
    render();
    applyMode();
  };
}
