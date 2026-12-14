import { button, element } from "./dom.js";
import { t } from "./i18n.js";

const labels = {
  available: ["Mise à jour de SVLight disponible", "SVLight update available"],
  scheduled: ["Installation prévue à la fermeture", "Update scheduled for shutdown"],
  busy: ["Mise à jour reportée. Une fenêtre est occupée.", "Update deferred. A window is busy."],
  saveRefused: ["Mise à jour reportée. Une sauvegarde a été refusée.", "Update deferred. A save was declined."],
  windowLost: ["Mise à jour reportée. Une fenêtre s’est fermée sans confirmation.", "Update deferred. A window closed without confirmation."],
  timeout: ["Mise à jour reportée. Une fenêtre n’a pas confirmé la fermeture.", "Update deferred. A window did not confirm shutdown."],
  saving: ["Enregistrement des fenêtres avant la mise à jour…", "Saving windows before the update…"],
  closing: ["Fermeture de SVLight pour la mise à jour…", "Closing SVLight for the update…"],
  installing: ["Installation de la mise à jour…", "Installing the update…"],
  restored: ["La version précédente de SVLight a été restaurée.", "The previous version of SVLight was restored."],
};

const canSchedule = new Set(["available", "busy", "saveRefused", "windowLost", "timeout"]);

export function updateNotification(host, { schedule, later }) {
  const notice = element("aside", "", "svlight-update-notice");
  notice.dataset.i18nContent = "";
  const message = element("p", "", "svlight-update-message");
  message.setAttribute("role", "status");
  const details = element("details", "", "svlight-update-notes");
  const summary = element("summary");
  const notes = element("p");
  details.append(summary, notes);

  const actions = element("div", "", "svlight-update-actions");
  const install = button("", () => run(schedule));
  const defer = button("", () => run(later));
  actions.append(install, defer);
  notice.append(message, details, actions);
  host.append(notice);

  let state;
  let pending = false;
  let failed = false;
  let destroyed = false;

  async function run(action) {
    if (pending || destroyed || !state?.candidate?.packageId) return;
    const packageId = state.candidate.packageId;
    pending = true;
    failed = false;
    render();
    try {
      await action(packageId);
    } catch {
      failed = state?.candidate?.packageId === packageId;
    } finally {
      pending = false;
      if (!destroyed) render();
    }
  }

  function render() {
    const label = Object.hasOwn(labels, state?.phase) ? labels[state.phase] : null;
    notice.hidden = !label;
    if (!label) return;
    const { candidate, phase } = state;
    const title = failed
      ? t("Action de mise à jour indisponible. Réessayez.", "Update action unavailable. Try again.")
      : t(...label);
    const text = candidate?.version ? `${title} · ${candidate.version}` : title;
    if (message.textContent !== text) message.textContent = text;
    summary.textContent = t("Notes de version", "Release notes");
    notes.textContent = candidate?.notes ?? "";
    details.hidden = !notes.textContent;
    install.textContent = t("Installer à la fermeture", "Install on exit");
    defer.textContent = t("Plus tard", "Later");
    install.hidden = !candidate || !canSchedule.has(phase);
    defer.hidden = !candidate || (install.hidden && phase !== "scheduled");
    actions.hidden = install.hidden && defer.hidden;
    install.disabled = defer.disabled = pending;
  }

  render();
  document.addEventListener("vslight:languagechange", render);

  return {
    show(next) {
      if (state?.candidate?.packageId !== next?.candidate?.packageId) details.open = false;
      state = next;
      failed = false;
      render();
    },
    destroy() {
      destroyed = true;
      document.removeEventListener("vslight:languagechange", render);
      notice.remove();
    },
  };
}
