import { $, modalChoice } from "./dom.js";
import { t } from "./i18n.js";

const key = (kind) => "vslight.restore." + kind;
const sessionKey = "vslight.openProjects";

export function preference(kind) {
  try {
    const value = localStorage.getItem(key(kind));
    if (value === "no" || value === "ask") return value;
  } catch { /* Keep the previous startup behavior. */ }
  return "yes";
}

export function initStartupPreferences() {
  for (const kind of ["projects", "agents"]) {
    const control = $("restore-" + kind);
    control.value = preference(kind);
    control.onchange = () => {
      try { localStorage.setItem(key(kind), control.value); }
      catch { control.value = preference(kind); }
    };
    window.addEventListener("storage", (event) => {
      if (!event.key || event.key === key(kind)) control.value = preference(kind);
    });
  }
}

// Each window records its own root. Serialise updates so concurrently restored
// WebViews cannot overwrite one another's entries.
export async function rememberProjects(workspace, label) {
  const record = () => {
    const id = workspace.startupId;
    if (!id) return;
    const saved = JSON.parse(localStorage.getItem(sessionKey) || "null");
    const current = saved?.id === id;
    const windows = current ? saved.windows : {};
    windows[label] = workspace.root;
    localStorage.setItem(sessionKey, JSON.stringify({ id, windows }));
    if (!current && saved?.windows) return Object.values(saved.windows);
  };
  try {
    return navigator.locks ? await navigator.locks.request(sessionKey, record) : record();
  } catch { return undefined; }
}

export async function shouldRestore(kind, labels) {
  const value = preference(kind);
  if (value !== "ask") return value === "yes";
  if (!labels.length) return false;
  $("restore-question").textContent = t(kind === "projects"
    ? "Rouvrir les autres dépôts de la dernière session ?"
    : "Reprendre les agents et leurs fils dans cette fenêtre ?");
  $("restore-list").textContent = labels.join("\n");
  return await modalChoice($("restore-choice")) === "yes";
}
