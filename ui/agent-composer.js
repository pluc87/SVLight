import { actionPopover } from "./action-popover.js";
import { button } from "./dom.js";
import { t } from "./i18n.js";

const svgNamespace = "http://www.w3.org/2000/svg";

export function composerIndicators(state, permissions) {
  const progress = document.createElement("span");
  progress.className = "composer-progress";
  progress.setAttribute("aria-hidden", "true");
  progress.hidden = true;
  state.before(progress);
  state.setAttribute("role", "status");

  const shield = document.createElementNS(svgNamespace, "svg");
  const path = document.createElementNS(svgNamespace, "path");
  shield.setAttribute("viewBox", "0 0 24 24");
  shield.setAttribute("aria-hidden", "true");
  path.setAttribute("d", "M12 3 4.5 6v5.5c0 4 3.2 7.6 7.5 9.5 4.3-1.9 7.5-5.5 7.5-9.5V6L12 3Zm-3 9 2 2 4-4");
  shield.append(path);
  permissions.prepend(shield);
  permissions.classList.add("composer-permissions");
  const menu = actionPopover();
  let select;
  const control = button("", () => {
    const label = select.getAttribute("aria-label") || t("Autorisations");
    menu.open(control, label, [...select.options].map((option) => [
      option.text, () => {
        if (select.value === option.value) return;
        select.value = option.value;
        refresh();
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }, !option.disabled, option.selected,
    ]));
  }, "permission-mode");
  control.setAttribute("aria-expanded", "false");

  function refresh() {
    if (!select) return;
    control.disabled = select.disabled;
    if (control.disabled) menu.dispose();
    control.textContent = (select.selectedOptions[0]?.text || t("Autorisations")) + " ▾";
    control.title = select.title || select.getAttribute("aria-label") || t("Autorisations");
    control.setAttribute("aria-label", control.title + " · " + control.textContent);
  }
  const observer = new MutationObserver(refresh);

  return {
    working(value) { progress.hidden = !value; },
    permission(input) {
      menu.dispose();
      observer.disconnect();
      select = input;
      if (input) {
        input.hidden = true;
        observer.observe(input, { attributes: true, childList: true, characterData: true, subtree: true });
      }
      permissions.replaceChildren(shield, ...(input ? [input, control] : []));
      refresh();
    },
    refresh,
    emphasize(value) { permissions.classList.toggle("emphasized", value); },
  };
}
