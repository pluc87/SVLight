import { $, report } from "./dom.js";
import { actionPopover } from "./action-popover.js";
import { t } from "./i18n.js";

const formats = ["UTF-8", "UTF-8 BOM", "UTF-16 LE", "UTF-16 BE"];
const indents = new WeakMap();

function indentation(doc) {
  if (indents.has(doc)) return indents.get(doc);
  let tabs = 0, spaces = 0, width = Infinity;
  for (let number = 1; number <= Math.min(doc.lines, 240); number++) {
    const leading = /^[ \t]+(?=\S)/.exec(doc.line(number).text)?.[0];
    if (!leading) continue;
    if (leading.startsWith("\t")) tabs++;
    else if (leading.length <= 8) { spaces++; width = Math.min(width, leading.length); }
  }
  const result = tabs > spaces ? "\t" : " ".repeat(Number.isFinite(width) ? width : 2);
  indents.set(doc, result);
  return result;
}

export function editorStatus({ active, workspace, save, encodingChanged, terminalHere, activateTab }) {
  const menu = actionPopover();
  let zoom = 13;
  let minimap = false;
  try {
    const size = Number(localStorage.getItem("vslight.editorZoom"));
    if (size >= 9 && size <= 28) zoom = size;
    minimap = localStorage.getItem("vslight.minimap") === "true";
  } catch {}

  function render() {
    const { tab, view } = active();
    for (const id of ["status-eol", "status-encoding", "status-indent", "status-minimap"]) $(id).hidden = !view;
    $("status-terminal-here").hidden = !view || !workspace()?.trusted || tab.draft;
    if (!view) return;
    $("status-eol").textContent = view.state.lineBreak === "\r\n" ? "CRLF" : "LF";
    $("status-encoding").textContent = tab.encoding;
    $("status-encoding").disabled = Boolean(tab.draft || tab.conflict);
    const unit = indentation(view.state.doc);
    $("status-indent").textContent = unit === "\t" ? t("Tabulations") : unit.length + " " + t("espaces");
    $("status-minimap").setAttribute("aria-pressed", String(minimap));
  }

  $("status-eol").onclick = () => {
    const { tab, view, module } = active();
    if (!view) return;
    menu.open($("status-eol"), t("Fins de ligne"), [["LF", "\n"], ["CRLF", "\r\n"]].map(([label, value]) =>
      [label, async () => {
        if (active().view !== view || tab.conflict) return;
        module.setEol(view, value);
        if (!tab.draft) await save(tab);
      }, view.state.lineBreak !== value && !tab.conflict]));
  };
  $("status-encoding").onclick = () => {
    const { tab, view } = active();
    if (!view || tab.draft || tab.conflict) return;
    menu.open($("status-encoding"), t("Encodage"), formats.map((encoding) =>
      [encoding, async () => {
        if (active().view !== view || tab.conflict) return;
        encodingChanged(tab, encoding);
        await save(tab);
      }, encoding !== tab.encoding]));
  };
  $("status-indent").onclick = () => {
    const { view } = active();
    if (!view) return;
    const indent = indentation(view.state.doc);
    const width = indent === "\t" ? view.state.tabSize : indent.length;
    const groups = new RegExp(" {" + width + "}", "g");
    menu.open($("status-indent"), t("Convertir l’indentation"), [[t("Tabulations"), "\t"], ["2 " + t("espaces"), "  "], ["4 " + t("espaces"), "    "]].map(([label, unit]) =>
      [label, () => {
        if (active().view !== view) return;
        const changes = [];
        for (let i = 1; i <= view.state.doc.lines; i++) {
          const line = view.state.doc.line(i);
          const prefix = /^[ \t]+/.exec(line.text)?.[0];
          if (!prefix) continue;
          const converted = prefix.replaceAll("\t", " ".repeat(width)).replace(groups, unit);
          if (converted !== prefix) changes.push({ from: line.from, to: line.from + prefix.length, insert: converted });
        }
        if (changes.length) view.dispatch({ changes, userEvent: "input" });
      }, true]));
  };
  $("status-terminal-here").onclick = () => {
    const name = active().tab?.name;
    if (name) terminalHere(name.split("/").slice(0, -1).join("/")).catch(report);
  };
  $("status-minimap").onclick = () => {
    minimap = !minimap;
    try { localStorage.setItem("vslight.minimap", String(minimap)); } catch {}
    const { view, module } = active();
    if (view) module.setMinimap(view, minimap).catch(report);
    render();
  };
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || document.querySelector("dialog[open]") || event.target.closest?.(".xterm")) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey && /^Digit[1-9]$/.test(event.code)) {
      if (activateTab(Number(event.code.at(-1)) - 1)) event.preventDefault();
      return;
    }
    const { view, module } = active();
    if (!view || event.altKey || !(event.ctrlKey || event.metaKey)) return;
    const delta = { Equal: 1, NumpadAdd: 1, Minus: -1, NumpadSubtract: -1 }[event.code];
    if (!delta) return;
    event.preventDefault();
    zoom = Math.max(9, Math.min(28, zoom + delta));
    module.setZoom(view, zoom);
    try { localStorage.setItem("vslight.editorZoom", String(zoom)); } catch {}
  });
  return {
    render,
    mounted(view, module) {
      if (zoom !== 13) module.setZoom(view, zoom);
      if (minimap) module.setMinimap(view, true).catch(report);
    },
  };
}
