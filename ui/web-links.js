import { actionPopover } from "./action-popover.js";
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

export function bindWebLinks(api) {
  let menu;
  const getLink = (event) => event.target.closest?.("a.web-link");
  const open = (address) => api("shell/open-url", { url: address }).catch(report);

  function activate(event) {
    const link = getLink(event);
    if (!link) return;
    event.preventDefault();
    if (event.type === "click" || event.button === 1) open(link.getAttribute("href"));
  }
  document.addEventListener("click", activate);
  document.addEventListener("auxclick", activate);
  document.addEventListener("contextmenu", (event) => {
    const link = getLink(event);
    if (!link) return;
    event.preventDefault();
    const address = link.getAttribute("href");
    menu ??= actionPopover();
    menu.open(link, t("Lien Web"), [
      [t("Ouvrir dans le navigateur"), () => open(address)],
      [t("Copier l’adresse du lien"), async () => {
        await navigator.clipboard.writeText(address);
        status(t("Adresse du lien copiée."));
      }],
    ], event);
  });
}
