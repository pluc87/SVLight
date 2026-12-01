import { t } from "./i18n.js";

export function agentConnection({ start, toggle, disconnected, recover, signal }) {
  let id;
  const notice = document.createElement("div");
  notice.className = "agent-recovery";
  notice.hidden = true;
  const text = document.createElement("span");
  text.setAttribute("role", "status");
  const resume = document.createElement("button");
  resume.type = "button";
  resume.className = "outline";
  resume.onclick = () => retry ? retry() : recover ? recover() : toggle.click();
  notice.append(text, resume);
  toggle.parentElement.after(notice);

  let interrupted = false;
  let disconnectReason;
  let retry;
  const label = () => {
    text.textContent = retry ? t("Impossible de rouvrir le fil. Tu peux réessayer ou choisir un autre fil.")
      : (disconnectReason || t("Le processus de l’agent s’est arrêté.")) + (interrupted
        ? " " + t("Le tour en cours a été interrompu. Le dernier message peut déjà figurer dans le fil.")
        : "");
    resume.textContent = t("Reprendre la conversation");
  };
  document.addEventListener("vslight:languagechange", label, { signal });

  return {
    async start() {
      const attempt = crypto.randomUUID();
      id = attempt;
      resume.disabled = true;
      try {
        const result = await start(attempt);
        if (id !== attempt) return;
        id = result.connection;
        notice.hidden = true;
        return result;
      } catch (error) {
        if (id === attempt) {
          id = undefined;
          throw error;
        }
      } finally {
        resume.disabled = false;
      }
    },
    get id() { return id; },
    matches(event) { return Boolean(id && event.connection === id); },
    get needsResume() { return !notice.hidden; },
    ready() {
      retry = undefined;
      notice.hidden = true;
    },
    unavailable(tryAgain) {
      retry = tryAgain;
      label();
      notice.hidden = false;
    },
    lost(reason) {
      interrupted = disconnected();
      disconnectReason = reason;
      label();
      notice.hidden = false;
    },
    clear() {
      id = undefined;
      this.ready();
    },
  };
}
