import { backendError, t } from "./i18n.js";

export const $ = (id) => document.getElementById(id);
export function element(tag, text = "", className = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

export function button(text, action, className = "", title = "") {
  const node = element("button", text, className);
  node.type = "button";
  if (title) node.title = node.ariaLabel = title;
  node.onclick = (event) => {
    try {
      action.call(node, event)?.catch?.(report);
    } catch (error) {
      report(error);
    }
  };
  return node;
}

export function status(text = "", error = false) {
  $("status").textContent = $("status").title = t(text);
  $("status").classList.toggle("error", error);
}

export function report(error) {
  status(backendError(error.message), true);
}

export function confirmAction(text) {
  const dialog = $("confirm-action");
  if (dialog.open) return Promise.resolve(false);
  $("confirm-text").textContent = t(text);
  return modalChoice(dialog).then((choice) => choice === "continue");
}

export function modalChoice(dialog) {
  if (dialog.open) return Promise.resolve("cancel");
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true });
    dialog.showModal();
  });
}

export const query = (params) => "?" + new URLSearchParams(params);
export const basename = (name) => name.split("/").at(-1);

export function tabNode(title, selected, select, close, tooltip = title) {
  const node = element("div", "", "tab" + (selected ? " selected" : ""));
  node.append(button(title, select, "tab-label", tooltip), button("×", close, "icon", `Fermer ${title}`));
  return node;
}
