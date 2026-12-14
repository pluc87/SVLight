import { actionPopover, bindContextMenu } from "./action-popover.js";
import "./context-menu.css";
import { bindSurfaceMenus, copyMenuAction, selectionText, workspaceMenuTrusted } from "./context-menus.js";
import { report, status } from "./dom.js";
import { t } from "./i18n.js";

export function isWebAddress(address) {
  if (!/^https?:\/\/[^\s]+$/i.test(address)) return false;
  try {
    const url = new URL(address);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch { return false; }
}

export function* webAddresses(text) {
  for (const match of text.matchAll(/https?:\/\/[^\s<>"`]+/gi)) {
    let address = match[0].replace(/[.,;!?]+$/, "");
    const trailing = address.match(/\)+$/)?.[0].length || 0;
    if (trailing) {
      const excess = address.split(")").length - address.split("(").length;
      if (excess > 0) address = address.slice(0, -Math.min(trailing, excess));
    }
    if (isWebAddress(address)) yield { address, index: match.index };
  }
}

export function bindWebLinks(api, trusted = workspaceMenuTrusted) {
  let menu;
  const getLink = (event) => event.target.closest?.("a.web-link");
  const open = (address) => trusted() && api("shell/open-url", { url: address }).catch(report);

  function activate(event) {
    const link = getLink(event);
    if (!link) return;
    event.preventDefault();
    if (event.type === "click" || event.button === 1) open(link.getAttribute("href"));
  }
  document.addEventListener("click", activate);
  document.addEventListener("auxclick", activate);
  bindContextMenu(document, (event) => {
    const link = getLink(event);
    if (!link) return;
    event.preventDefault();
    const address = link.getAttribute("href");
    menu ??= actionPopover();
    const selection = selectionText(link);
    menu.open(link, t("Lien Web"), [
      ...(selection ? [copyMenuAction(t("Copier la sélection"), selection)] : []),
      ...(trusted() ? [[t("Ouvrir dans le navigateur"), () => open(address)]] : []),
      [t("Copier l’adresse du lien"), async () => {
        await navigator.clipboard.writeText(address);
        status(t("Adresse du lien copiée."));
      }, Boolean(navigator.clipboard?.writeText)],
    ], event);
  });
  bindSurfaceMenus({ trusted });
}
