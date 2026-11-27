import { $ } from "./dom.js";
import { t } from "./i18n.js";

export function agentLayout({ names, chats, current, changed }) {
  const selector = $("agents-secondary");
  const toggle = $("agents-split");
  let pinned;
  let excluded;
  function options() {
    return [...chats].filter((key) => key !== current());
  }
  function render() {
    if (pinned && !options().includes(pinned)) pinned = options()[0];
    const active = Boolean(pinned);
    $("layout").classList.toggle("agents-split", active);
    toggle.setAttribute("aria-expanded", String(active));
    toggle.title = toggle.ariaLabel = active ? t("Fermer le deuxième panneau", "Close second panel") :
      t("Afficher deux agents", "Show two agents");
    selector.hidden = !active;
    if (active && excluded !== current()) {
      selector.replaceChildren(...options().map((key) => new Option(names[key], key)));
      excluded = current();
    }
    if (active) selector.value = pinned;
  }
  toggle.onclick = () => {
    pinned = pinned ? undefined : options()[0];
    changed();
  };
  selector.onchange = () => { pinned = selector.value; changed(); };
  document.addEventListener("vslight:languagechange", render);
  return {
    render, get secondary() { return pinned; },
    restore(value) { pinned = chats.has(value) ? value : undefined; },
    selectPrimary(previous, next) { if (pinned === next) pinned = chats.has(previous) ? previous : options()[0]; },
  };
}
