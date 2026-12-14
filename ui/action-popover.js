import { button, element } from "./dom.js";

let activeMenu;

export const isContextKey = (event) => !event.isComposing && !event.repeat &&
  !event.ctrlKey && !event.metaKey && !event.altKey &&
  (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"));

export function bindContextMenu(target, handler, options) {
  function handle(event) {
    if (!event.defaultPrevented && (event.type === "contextmenu" || isContextKey(event))) handler(event);
  }
  target.addEventListener("contextmenu", handle, options);
  target.addEventListener("keydown", handle, options);
}

export function dismissActionMenu(restoreFocus = false) {
  activeMenu?.dispose(restoreFocus);
}

export function actionPopover() {
  let root;
  let branch;
  let anchor;
  let restore;
  let listeners;

  const menu = {
    dispose(restoreFocus = false) {
      if (!root) return;
      listeners.abort();
      closeBranch();
      root.remove();
      root = undefined;
      if (anchor?.hasAttribute("aria-expanded") && !anchor.matches(".tree-row")) {
        anchor.setAttribute("aria-expanded", "false");
      }
      anchor = undefined;
      if (activeMenu === menu) activeMenu = undefined;
      const returnFocus = restore;
      restore = undefined;
      if (restoreFocus) returnFocus?.();
    },
    open(control, label, actions, pointer, { focus, heading = false } = {}) {
      dismissActionMenu();
      if (!actions.some(Boolean)) return;

      anchor = control;
      const previous = document.activeElement;
      const source = pointer?.type === "keydown" ? pointer.target : control;
      const trigger = source?.closest("button, a[href], input, textarea, select, [tabindex], [contenteditable=true]");
      restore = focus || (() => {
        const node = trigger?.isConnected ? trigger : previous;
        node?.focus({ preventScroll: true });
      });
      listeners = new AbortController();
      const { signal } = listeners;
      const rect = control.getBoundingClientRect();
      const hasPointer = pointer && (pointer.type !== "keydown") &&
        (pointer.button === 2 || pointer.clientX || pointer.clientY);
      root = render(label, actions, true, heading);
      activeMenu = menu;
      if (control.hasAttribute("aria-expanded") && !control.matches(".tree-row")) {
        control.setAttribute("aria-expanded", "true");
      }
      root.showPopover();
      const x = hasPointer ? pointer.clientX : rect.left;
      const y = hasPointer ? pointer.clientY : rect.bottom;
      place(root, x, y);
      focusChoice(root.querySelector("[aria-current=true]:enabled") || options(root)[0] || root);

      document.addEventListener("pointerdown", (event) => {
        if (!root.contains(event.target) && !branch?.panel.contains(event.target)) menu.dispose();
      }, { capture: true, signal });
      window.addEventListener("resize", () => menu.dispose(true), { signal });
      window.addEventListener("blur", () => menu.dispose(), { signal });
      document.addEventListener("vslight:languagechange", () => menu.dispose(true), { signal });
      root.addEventListener("toggle", (event) => {
        if (event.newState === "closed") menu.dispose();
      }, { signal });
    },
  };

  function closeBranch() {
    if (!branch) return;
    branch.trigger.setAttribute("aria-expanded", "false");
    branch.panel.remove();
    branch = undefined;
  }

  function render(label, actions, top, heading = false) {
    const panel = element("div", "", "action-popover vslight-action-menu");
    panel.setAttribute("popover", top ? "auto" : "manual");
    panel.setAttribute("role", "menu");
    panel.setAttribute("aria-label", label);
    panel.tabIndex = -1;
    if (heading) {
      const title = element("div", label, "action-menu-heading");
      title.setAttribute("role", "presentation");
      panel.append(title);
    }
    let separator = false;
    for (const entry of actions) {
      if (!entry) {
        separator = panel.childElementCount > 0;
        continue;
      }
      if (separator) {
        const rule = element("div");
        rule.setAttribute("role", "separator");
        panel.append(rule);
        separator = false;
      }
      // A function performs an action. An array opens a submenu.
      const [text, action, enabled = true, selected = false, shortcut] = entry;
      const submenu = Array.isArray(action);
      const option = button("", () => {
        if (!anchor?.isConnected) return menu.dispose();
        if (submenu) {
          openBranch(option, text, action);
        } else {
          menu.dispose(true);
          return action();
        }
      });
      option.append(element("span", text));
      option.setAttribute("role", "menuitem");
      option.tabIndex = -1;
      option.disabled = !enabled;
      if (selected) option.setAttribute("aria-current", "true");
      if (shortcut) option.append(element("kbd", shortcut));
      if (submenu) {
        option.setAttribute("aria-haspopup", "menu");
        option.setAttribute("aria-expanded", "false");
        const arrow = element("span", "›", "action-menu-arrow");
        arrow.setAttribute("aria-hidden", "true");
        option.append(arrow);
      }
      panel.append(option);
    }

    panel.addEventListener("focusin", (event) => {
      if (top && branch && event.target !== branch.trigger) closeBranch();
    });
    panel.addEventListener("contextmenu", (event) => event.preventDefault());
    panel.addEventListener("keydown", (event) => navigate(event, panel, top));
    (anchor.closest("dialog[open]") || document.body).append(panel);
    return panel;
  }

  function openBranch(trigger, label, actions) {
    closeBranch();
    const panel = render(label, actions, false);
    branch = { panel, trigger };
    trigger.setAttribute("aria-expanded", "true");
    panel.showPopover();
    const rect = trigger.getBoundingClientRect();
    const x = rect.right + panel.offsetWidth + 4 <= innerWidth ? rect.right : rect.left - panel.offsetWidth;
    place(panel, x, rect.top);
    focusChoice(options(panel)[0] || panel);
  }

  function navigate(event, panel, top) {
    const choices = options(panel);
    const index = choices.indexOf(document.activeElement);
    const { key } = event;
    if (key === "Tab") {
      menu.dispose(true);
      return;
    }
    if (key === "Escape" && top) menu.dispose(true);
    else if (!top && (key === "Escape" || key === "ArrowLeft")) {
      const trigger = branch.trigger;
      closeBranch();
      focusChoice(trigger);
    } else if ((key === "Enter" || key === " ") && choices[index]) choices[index].click();
    else if (key === "ArrowRight" && top && choices[index]?.hasAttribute("aria-haspopup")) choices[index].click();
    else if (key === "Home") focusChoice(choices[0]);
    else if (key === "End") focusChoice(choices.at(-1));
    else if (key === "ArrowDown") focusChoice(choices[(index + 1) % choices.length]);
    else if (key === "ArrowUp") focusChoice(choices[(Math.max(index, 0) - 1 + choices.length) % choices.length]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return menu;
}

function options(panel) {
  return [...panel.querySelectorAll("button:enabled")];
}

function focusChoice(choice) {
  choice?.focus({ preventScroll: true });
  choice?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function place(panel, x, y) {
  panel.style.left = Math.max(4, Math.min(x, innerWidth - panel.offsetWidth - 4)) + "px";
  panel.style.top = Math.max(4, Math.min(y, innerHeight - panel.offsetHeight - 4)) + "px";
}
