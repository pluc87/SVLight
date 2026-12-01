import { $, button, element } from "./dom.js";
import { t } from "./i18n.js";

export function agentUsage({ api, names, current, codexRunning }) {
  const dialog = $("agent-usage");
  const result = $("agent-usage-result");
  const usage = new Map();
  let agent;
  let revision = 0;
  const format = (value) => new Intl.NumberFormat(document.documentElement.lang).format(value);
  const key = (name, id) => JSON.stringify([name, id]);

  function renderUsage() {
    const record = usage.get(key(agent, current(agent)));
    const lines = [];
    if (Number.isFinite(record?.used) && Number.isFinite(record?.size) && record.size > 0) {
      lines.push(t("Contexte du fil", "Conversation context") + " · " + format(record.used) + " / " + format(record.size));
    }
    if (Number.isFinite(record?.cost?.amount) && typeof record.cost.currency === "string") {
      lines.push(t("Coût cumulé du fil", "Conversation cost") + " · " + format(record.cost.amount) + " " + record.cost.currency.slice(0, 16));
    }
    lines.push(t("Solde du compte indisponible via ce CLI.", "Account balance unavailable through this CLI."));
    result.replaceChildren(...lines.map((line) => element("p", line)));
  }

  function renderCodex(data) {
    const entries = Object.entries(data.buckets || {}).slice(0, 16);
    if (!entries.length && data.limits) entries.push(["Codex", data.limits]);
    result.replaceChildren();
    for (const [id, limits] of entries) {
      const group = element("section");
      group.append(element("strong", limits.limitName || id));
      for (const [index, window] of [limits.primary, limits.secondary].entries()) {
        if (!Number.isFinite(window?.usedPercent)) continue;
        const available = Math.max(0, Math.min(100, 100 - window.usedPercent));
        const minutes = window.windowDurationMins;
        const label = Number.isFinite(minutes)
          ? minutes % 1440 === 0 ? minutes / 1440 + " j" : minutes % 60 === 0 ? minutes / 60 + " h" : minutes + " min"
          : index === 0 ? t("Fenêtre principale", "Primary window") : t("Fenêtre secondaire", "Secondary window");
        const reset = Number.isFinite(window.resetsAt)
          ? " · " + t("Reprise", "Resets") + " " + new Date(window.resetsAt * 1000).toLocaleString() : "";
        group.append(element("p", label + " · " + format(Math.round(available)) + " % " + t("restant", "remaining") + reset));
      }
      const credits = limits.credits;
      if (credits?.unlimited) group.append(element("p", t("Crédits illimités", "Unlimited credits")));
      else if (credits?.balance != null) group.append(element("p", t("Solde de crédits", "Credit balance") + " · " + credits.balance));
      if (group.children.length > 1) result.append(group);
    }
    if (!result.children.length) result.append(element("p", t("Aucun quota communiqué par Codex.", "Codex reported no usage limits.")));
  }

  async function open(name) {
    if (dialog.open) return;
    agent = name;
    const request = ++revision;
    $("agent-usage-title").textContent = t("Utilisation", "Usage") + " · " + names[name];
    result.textContent = t("Chargement…", "Loading…");
    dialog.showModal();
    if (name !== "codex") { renderUsage(); return; }
    if (!codexRunning()) {
      result.textContent = t("Démarre Codex pour consulter ses quotas.", "Start Codex to check its limits.");
      return;
    }
    try {
      const data = await api("codex/usage", {});
      if (dialog.open && revision === request) renderCodex(data);
    } catch (error) {
      if (dialog.open && revision === request) result.textContent = error.message;
    }
  }

  return {
    connect(name, bar) {
      const control = button("◎", () => open(typeof name === "function" ? name() : name),
        "session-icon", t("Utilisation et quotas", "Usage and limits"));
      bar.append(control);
      return control;
    },
    update(name, record) {
      if (typeof record?.id !== "string") return;
      const id = key(name, record.id);
      if (!usage.has(id) && usage.size >= 24) usage.delete(usage.keys().next().value);
      usage.set(id, record);
      if (dialog.open && agent === name && current(name) === record.id) renderUsage();
    },
  };
}
