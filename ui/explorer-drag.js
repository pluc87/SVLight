import { basename, report } from "./dom.js";

const dragType = "application/x-svlight-file";
const parent = (name) => name.slice(0, Math.max(0, name.lastIndexOf("/")));

export function explorerDrag(host, changeFile, root = () => "") {
  let source;
  let highlighted;
  function highlight(target) {
    if (highlighted === target) return;
    highlighted?.classList.remove("tree-drop-target");
    highlighted = target;
    highlighted?.classList.add("tree-drop-target");
  }
  function clear() {
    source?.classList.remove("tree-drag-source");
    source = undefined;
    highlight();
  }
  function destination(event) {
    if (!source || !source.isConnected || !event.dataTransfer?.types.includes(dragType)) return;
    const row = event.target.closest(".tree-row");
    const folder = row ? row.dataset.directory : root();
    if (folder === undefined || folder === parent(source.dataset.path)) return;
    return { target: row || host, folder };
  }
  host.addEventListener("dragstart", (event) => {
    const row = event.target.closest('.tree-row[draggable="true"]');
    if (!row || !event.dataTransfer) return;
    source = row;
    row.classList.add("tree-drag-source");
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(dragType, row.dataset.path);
  });
  host.addEventListener("dragover", (event) => {
    const drop = destination(event);
    highlight(drop?.target);
    if (!drop) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = event.ctrlKey || event.metaKey ? "copy" : "move";
  });
  host.addEventListener("dragleave", (event) => {
    if (!host.contains(event.relatedTarget)) highlight();
  });
  host.addEventListener("drop", (event) => {
    const drop = destination(event);
    if (!drop) return;
    event.preventDefault();
    const name = source.dataset.path;
    const copy = event.ctrlKey || event.metaKey || event.dataTransfer.dropEffect === "copy";
    const target = drop.folder ? drop.folder + "/" + basename(name) : basename(name);
    clear();
    changeFile(name, target, drop.folder, copy).catch(report);
  });
  host.addEventListener("dragend", clear);
}
