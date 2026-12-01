import { $, element } from "./dom.js";
import { t } from "./i18n.js";

const noticeKey = "vslight.cliUpdateNotices";

export function updateAvailable(installed, published) {
  const local = /\b(\d{1,8})\.(\d{1,8})\.(\d{1,8})(-[\w.-]+)?/.exec(installed);
  if (!local) return false;
  const remote = published.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = remote[index] - Number(local[index + 1]);
    if (difference) return difference > 0;
  }
  return Boolean(local[4]);
}

function notices() {
  try {
    const saved = JSON.parse(localStorage.getItem(noticeKey) || "{}");
    return new Map(Object.entries(saved));
  } catch { return new Map(); }
}

export function cliUpdateNotice({ api, workspace, agentNames, openProfiles }) {
  let scheduled = false;
  const card = $("cli-update-notice");
  const dismiss = $("cli-update-dismiss");
  const details = $("cli-update-details");
  let updates = [];
  dismiss.onclick = () => { card.hidden = true; };
  details.onclick = () => {
    if (updates.length) openProfiles(updates[0].agent);
    card.hidden = true;
  };

  function render() {
    $("cli-update-title").textContent = t("Mises à jour des CLI");
    $("cli-update-list").replaceChildren(...updates.map(({ agent, version }) =>
      element("li", agentNames[agent] + " · " + version)));
    details.textContent = t("Voir les versions");
    dismiss.setAttribute("aria-label", t("Fermer la notification"));
    dismiss.title = dismiss.getAttribute("aria-label");
  }
  document.addEventListener("vslight:languagechange", () => { if (!card.hidden) render(); });

  async function check() {
    const current = workspace();
    if (!current?.trusted) return;
    const sameWorkspace = () => Boolean(workspace()?.trusted && workspace().root === current.root);
    const previous = notices();
    const available = [];
    for (const agent of Object.keys(agentNames)) {
      if (!sameWorkspace()) return;
      try {
        const local = await api("profile/version", { agent });
        if (!sameWorkspace() || !local?.version) continue;
        const { version } = await api("profile/latest-version", { agent });
        if (updateAvailable(local.version, version) && previous.get(agent) !== version) {
          available.push({ agent, version });
        }
      } catch { /* Missing tools and offline catalogs have no update to announce. */ }
    }
    if (!available.length || !sameWorkspace()) return;
    updates = available;
    render();
    card.hidden = false;
    for (const { agent, version } of available) previous.set(agent, version);
    try { localStorage.setItem(noticeKey, JSON.stringify(Object.fromEntries(previous))); }
    catch { /* The notification stays available even if preferences cannot be saved. */ }
  }

  return () => {
    if (scheduled || !workspace()?.trusted) return;
    scheduled = true;
    setTimeout(() => {
      const run = navigator.locks
        ? navigator.locks.request(noticeKey, { ifAvailable: true }, (lock) => lock && check())
        : check();
      run.catch(() => {});
    }, 1200);
  };
}
