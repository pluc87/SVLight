import { button, element } from "./dom.js";

export function actionPopover() {
  const panel = element("div", "", "action-popover");
  panel.setAttribute("popover", "auto");
  panel.setAttribute("role", "group");
  let anchor;
  panel.addEventListener("toggle", () => {
    const open = panel.matches(":popover-open");
    anchor?.setAttribute("aria-expanded", String(open));
    if (!open) panel.remove();
  });
  panel.onkeydown = (event) => {
    if (event.key === "Escape") anchor?.focus();
    const choices = [...panel.querySelectorAll("button:enabled")];
    const index = choices.indexOf(document.activeElement);
    if (!choices.length || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
    choices[next].focus();
  };
  return {
    dispose() {
      panel.remove();
      anchor?.setAttribute("aria-expanded", "false");
    },
    open(control, label, actions, pointer) {
      if (!panel.isConnected) document.body.append(panel);
      anchor?.setAttribute("aria-expanded", "false");
      anchor = control;
      panel.setAttribute("aria-label", label);
      panel.replaceChildren(...actions.map(([text, action, enabled = true, selected = false]) => {
        const option = button(text, () => {
          panel.hidePopover();
          anchor?.focus({ preventScroll: true });
          return action();
        });
        option.disabled = !enabled;
        if (selected) option.setAttribute("aria-current", "true");
        return option;
      }));
      const rect = control.getBoundingClientRect();
      panel.style.left = "0px";
      panel.style.top = "0px";
      if (!panel.matches(":popover-open")) panel.showPopover();
      const [x, y] = pointer?.clientX || pointer?.clientY ? [pointer.clientX, pointer.clientY] : [rect.left, rect.bottom];
      panel.style.left = Math.max(4, Math.min(x, innerWidth - panel.offsetWidth - 4)) + "px";
      panel.style.top = Math.max(4, Math.min(y, innerHeight - panel.offsetHeight - 4)) + "px";
      const current = panel.querySelector('[aria-current="true"]:enabled') || panel.querySelector("button:enabled");
      current?.focus({ preventScroll: true });
      if (current && panel.scrollHeight > panel.clientHeight) panel.scrollTop = current.offsetTop;
    },
  };
}
