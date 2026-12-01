import { $ } from "./dom.js";
import { t } from "./i18n.js";

export function memoryIndicator(api) {
  const toggle = $("debug-memory");
  const output = $("status-memory");
  let timer;
  let generation = 0;
  try { toggle.checked = localStorage.getItem("vslight.debug") === "true"; } catch {}
  function refresh() {
    const current = ++generation;
    clearTimeout(timer);
    if (!toggle.checked || document.hidden) { output.hidden = true; return; }
    api("debug/memory", {}).then((bytes) => {
      if (current !== generation) return;
      output.hidden = !Number.isFinite(bytes);
      if (output.hidden) return;
      output.textContent = Math.round(bytes / (1024 * 1024)) + " " + t("Mio", "MiB");
      output.title = t("Mémoire privée du processus principal");
      timer = setTimeout(refresh, 5000);
    }).catch(() => { if (current === generation) output.hidden = true; });
  }
  toggle.onchange = () => {
    try { localStorage.setItem("vslight.debug", String(toggle.checked)); } catch {}
    refresh();
  };
  document.addEventListener("visibilitychange", refresh);
  refresh();
}
