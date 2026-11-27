import { $, button, element, report } from "./dom.js";
import { t } from "./i18n.js";
import { matchesShortcut } from "./shortcuts.js";

export function commandPalette(commands) {
  const dialog = $("command-palette");
  const input = $("command-query");
  const list = $("command-list");
  let items = [];
  let selected = 0;
  const normalize = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

  function select(index) {
    selected = (index + items.length) % Math.max(1, items.length);
    for (const [i, node] of [...list.children].entries()) node.classList.toggle("current", i === selected);
    if (items.length) list.children[selected].scrollIntoView({ block: "nearest" });
  }

  function run(action) {
    dialog.close();
    Promise.resolve().then(action).catch(report);
  }

  function render() {
    const terms = normalize(input.value).trim().split(/\s+/);
    items = commands.filter(([fr, en, , enabled]) => (!enabled || enabled()) &&
      terms.every((term) => normalize(fr + " " + en).includes(term)));
    list.replaceChildren(...items.map(([fr, en, action]) => button(t(fr, en), () => run(action))));
    if (!items.length) list.append(element("p", t("Aucune commande trouvée.", "No commands found."), "group-label"));
    select(0);
  }

  function open() {
    if (dialog.open || document.querySelector("dialog[open]")) return;
    input.value = "";
    dialog.showModal();
    render();
    input.focus();
  }
  $("command-open").onclick = open;
  $("command-close").onclick = () => dialog.close();
  input.oninput = render;
  input.onkeydown = (event) => {
    if (!items.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      select(selected + (event.key === "ArrowDown" ? 1 : -1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(items[selected][2]);
    }
  };
  document.addEventListener("keydown", (event) => {
    if (!event.defaultPrevented && matchesShortcut(event, "commands") && !event.target.closest(".xterm")) {
      event.preventDefault();
      open();
    }
  });
  document.addEventListener("vslight:languagechange", () => { if (dialog.open) render(); });
}
