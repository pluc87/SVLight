import { $, button, element, report } from "./dom.js";
import { t } from "./i18n.js";

const sourceText = (value) => Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "";
const maxCells = 1000;

export function parseNotebook(text) {
  if (text == null) return { cells: [], kernel: "", title: "" };
  const file = JSON.parse(text);
  if (file?.nbformat !== 4 || !Array.isArray(file.cells)) throw Error(t("Notebook Jupyter v4 invalide.", "Invalid Jupyter v4 notebook."));
  const kernel = file.metadata?.kernelspec?.name || "python3";
  const cells = file.cells.slice(0, maxCells).map((cell, index) => ({
    index, id: typeof cell?.id === "string" ? cell.id : null, source: sourceText(cell?.source),
    type: cell?.cell_type ?? "raw", outputs: Array.isArray(cell?.outputs) ? cell.outputs : [],
    execution: cell?.execution_count ?? null, metadata: cell?.metadata ?? {},
  }));
  const language = file.metadata?.kernelspec?.language || file.metadata?.language_info?.name;
  return { cells, kernel, title: file.metadata?.kernelspec?.display_name || kernel,
    python: language?.toLowerCase?.() === "python" || !language && /^python/i.test(kernel),
    truncated: file.cells.length > maxCells };
}

function signature(cell) { return cell.type + "\0" + cell.source; }
function sameOutputs(old, next) {
  return old.execution === next.execution && JSON.stringify(old.outputs) === JSON.stringify(next.outputs);
}

export function compareCells(before, after) {
  const matched = new Map(), used = new Set(), ids = new Map(), sources = new Map();
  const add = (map, key, cell) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(cell);
  };
  for (const cell of before) {
    if (cell.id) add(ids, cell.id, cell);
    add(sources, signature(cell), cell);
  }
  function pair(next, candidates) {
    const prior = candidates?.find((cell) => !used.has(cell.index));
    if (!prior) return;
    used.add(prior.index);
    matched.set(next.index, prior);
  }
  for (const cell of after) if (cell.id) pair(cell, ids.get(cell.id));
  for (const cell of after) if (!matched.has(cell.index)) pair(cell, sources.get(signature(cell)));
  const oldUnmatched = before.filter((cell) => !used.has(cell.index));
  const newUnmatched = after.filter((cell) => !matched.has(cell.index));
  for (const cell of newUnmatched) pair(cell,
    oldUnmatched.filter((old) => old.type === cell.type && Math.abs(old.index - cell.index) <= 1)
      .sort((a, b) => Math.abs(a.index - cell.index) - Math.abs(b.index - cell.index)));
  const ordered = after.filter((cell) => matched.has(cell.index));
  const moved = new Set();
  let left = -1;
  let right = Infinity;
  for (let index = 0; index < ordered.length; index++) {
    const forward = ordered[index];
    const backward = ordered[ordered.length - index - 1];
    const first = matched.get(forward.index).index;
    const last = matched.get(backward.index).index;
    if (first < left) moved.add(forward.index);
    if (last > right) moved.add(backward.index);
    left = Math.max(left, first);
    right = Math.min(right, last);
  }
  const changes = [];
  for (const next of after) {
    const old = matched.get(next.index);
    if (!old) changes.push({ kind: "added", next });
    else if (signature(old) !== signature(next) || !sameOutputs(old, next) ||
        JSON.stringify(old.metadata) !== JSON.stringify(next.metadata)) changes.push({ kind: "modified", old, next });
    else if (moved.has(next.index)) changes.push({ kind: "moved", old, next });
  }
  for (const old of before) if (!used.has(old.index)) changes.push({ kind: "removed", old });
  return changes.sort((a, b) => (a.next?.index ?? a.old.index) - (b.next?.index ?? b.old.index));
}

function outputNode(output) {
  if (!output) return;
  if (output.output_type === "stream") return element("pre", sourceText(output.text).slice(0, 48_000), "notebook-output");
  if (output.output_type === "error") return element("pre",
    (sourceText(output.traceback?.join?.("\n")) || [output.ename, output.evalue].filter(Boolean).join(": ")).slice(0, 48_000)
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ""), "notebook-output notebook-error");
  for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
    const base64 = sourceText(output.data?.[type]);
    if (!base64 || base64.length > 700_000 || !/^[A-Za-z\d+/=\r\n]+$/.test(base64)) continue;
    const image = element("img", "", "notebook-image");
    image.loading = "lazy";
    image.alt = t("Image produite par la cellule", "Cell output image");
    image.src = "data:" + type + ";base64," + base64;
    return image;
  }
  const text = sourceText(output.data?.["text/plain"]);
  if (text) return element("pre", text.slice(0, 48_000), "notebook-output");
  if (Object.keys(output.data || {}).length) return element("small", t("Sortie de type non affiché", "Unsupported output type"), "linked-meta");
}

export function updateCell(text, cell, change) {
  const notebook = JSON.parse(text);
  const entry = cell.id ? notebook.cells.find((candidate) => candidate.id === cell.id) : notebook.cells[cell.index];
  if (!entry || entry.cell_type !== cell.type || sourceText(entry.source) !== cell.source) {
    throw Error(t("Cette cellule a changé depuis son ouverture.", "This cell changed after it was opened."));
  }
  change(entry);
  const indentation = (text.match(/\r?\n([ \t]+)"/)?.[1] || " ").slice(0, 8);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return JSON.stringify(notebook, null, indentation).replaceAll("\n", newline) + (/\r?\n$/.test(text) ? newline : "");
}

export function notebookPanel({ api, trusted, root, commit }) {
  const pane = $("notebook-pane");
  const body = $("notebook-cells");
  const environment = $("notebook-environment");
  let active;
  const running = new Map();
  const sessions = new Map();

  function clear() {
    active = null;
    pane.hidden = true;
    body.replaceChildren();
  }

  function outputs(into, values) {
    into.replaceChildren(...values.slice(0, 100).map(outputNode).filter(Boolean));
  }

  function session(name) {
    if (!sessions.has(name)) {
      let project = false;
      try { project = localStorage.getItem(environmentKey(name)) === "project"; } catch {}
      sessions.set(name, { results: new Map(), edits: new Map(), kernel: false, project });
    }
    return sessions.get(name);
  }
  const environmentKey = (name) => "vslight.notebookEnvironment:" + JSON.stringify([root(), name]);

  function renderState() {
    const state = sessions.get(active?.name);
    const busy = state?.ticket != null;
    for (const control of body.querySelectorAll("[data-run-cell]")) {
      control.disabled = busy || !trusted() || state?.edits.has(Number(control.dataset.runCell)) ||
        Boolean(state?.python && state.project && state.available !== true);
    }
    for (const control of body.querySelectorAll("[data-edit-cell]")) {
      control.disabled = state?.edits.has(Number(control.dataset.editCell));
    }
    environment.disabled = Boolean(state?.kernel) || !trusted();
    $("notebook-interrupt").disabled = !busy || !trusted();
    $("notebook-stop").disabled = !state?.kernel || !trusted();
    $("notebook-state").textContent = busy ? t("Cellule en cours…", "Cell running…") :
      state?.kernel ? t("Noyau actif", "Kernel running") : "";
  }

  async function run(tab, book, cell, into, count) {
    const state = session(tab.name);
    if (!trusted() || state.ticket) return;
    const id = crypto.randomUUID();
    const record = { state, cell, values: [], into, count };
    state.ticket = id;
    state.kernel = true;
    state.results.set(cell.index, record);
    running.set(id, record);
    outputs(into, []);
    renderState();
    try {
      const result = await api("notebook/run", { name: tab.name, id, kernel: book.kernel, code: cell.source,
        project: Boolean(book.python && state.project) });
      record.execution = result.execution;
      record.finished = true;
      record.values = result.outputs || [];
      outputs(record.into, record.values);
      record.count.textContent = result.execution == null ? "" : "[" + result.execution + "]";
      await commit(tab, updateCell(tab.state.sliceDoc(), cell, (entry) => {
        entry.execution_count = result.execution;
        entry.outputs = record.values.map((value) => value.output_type === "update_display_data"
          ? { output_type: "display_data", data: value.data, metadata: {} }
          : value.output_type === "stream" ? { name: "stdout", ...value }
            : value.output_type === "execute_result"
              ? { metadata: {}, execution_count: result.execution, ...value }
              : value.output_type === "display_data" ? { metadata: {}, ...value } : value);
      }), true);
    } catch (error) {
      record.values.push({ output_type: "error", evalue: error.message });
      outputs(record.into, record.values);
      report(error);
    } finally {
      running.delete(id);
      if (state.ticket === id) state.ticket = undefined;
      renderState();
    }
  }

  async function markdownCell(cell, into) {
    const { markdown } = await import("./markdown.js");
    into.replaceChildren(markdown(cell.source));
  }

  function editCell(tab, cell, into) {
    const state = session(tab.name);
    if (!state.edits.has(cell.index)) state.edits.set(cell.index, cell.source);
    const form = element("div", "", "notebook-edit");
    const field = element("textarea");
    field.rows = Math.max(3, Math.min(15, cell.source.split("\n").length));
    field.spellcheck = false;
    field.ariaLabel = t("Contenu de la cellule", "Cell content");
    field.value = state.edits.get(cell.index);
    field.oninput = () => state.edits.set(cell.index, field.value);
    const actions = element("div", "", "notebook-edit-actions");
    actions.append(button(t("Appliquer", "Apply"), async () => {
      try {
        await commit(tab, updateCell(tab.state.sliceDoc(), cell, (entry) => {
          entry.source = Array.isArray(entry.source) ? field.value.match(/[^\n]*\n|[^\n]+$/g) || [] : field.value;
        }));
        state.edits.delete(cell.index);
        if (active === tab) view(tab);
      } catch (error) { report(error); }
    }, "primary"), button(t("Annuler", "Cancel"), () => {
      state.edits.delete(cell.index);
      if (active === tab) view(tab);
    }, "outline"));
    form.append(field, actions);
    into.replaceWith(form);
    renderState();
    return field;
  }

  async function chooseEnvironment(tab, book) {
    environment.hidden = true;
    if (!book.python || !trusted()) return;
    const state = session(tab.name);
    const { available } = await api("notebook/environment", { name: tab.name }).catch(() => ({ available: false }));
    if (active !== tab) return;
    state.available = available;
    if (!available && !state.project) return;
    const option = new Option(available ? t("Utiliser le .venv du projet", "Use project .venv") :
      t(".venv introuvable", ".venv not found"), "project");
    option.disabled = !available;
    environment.replaceChildren(new Option(t("Noyau du notebook", "Notebook kernel"), "default"), option);
    environment.value = state.project ? "project" : "default";
    environment.hidden = false;
    renderState();
  }

  function view(tab) {
    active = tab;
    pane.hidden = false;
    body.replaceChildren();
    const diff = Boolean(tab.notebookDiff);
    $("notebook-stop").hidden = $("notebook-interrupt").hidden = diff;
    environment.hidden = true;
    $("notebook-state").textContent = "";
    try {
      if (diff) {
        const before = parseNotebook(tab.notebookDiff.before);
        const after = parseNotebook(tab.notebookDiff.after);
        const changes = compareCells(before.cells, after.cells);
        $("notebook-title").textContent = t("Diff des cellules", "Cell diff") + " · " + changes.length;
        if (!changes.length) body.append(element("p", t("Aucun changement dans les cellules.", "No cell changes."), "group-label"));
        for (const { kind, old, next } of changes) {
          const cell = element("article", "", "notebook-cell notebook-" + kind);
          const label = { added: t("Ajout", "Added"), modified: t("Modification", "Modified"),
            removed: t("Suppression", "Removed"), moved: t("Déplacement", "Moved") }[kind];
          const locations = [old && old.index + 1, next && next.index + 1].filter(Boolean).join(" → ");
          cell.append(element("strong", label + " · " + t("Cellule", "Cell") + " " + locations + " · " + (next || old).type));
          const versions = element("div", "", "notebook-versions");
          for (const [label, entry] of [[t("Avant", "Before"), old], [t("Après", "After"), next]]) {
            if (!entry) continue;
            const panel = element("section");
            panel.append(element("small", label, "linked-meta"), element("pre", entry.source));
            const result = element("div");
            outputs(result, entry.outputs);
            panel.append(result);
            versions.append(panel);
          }
          cell.append(versions);
          body.append(cell);
        }
        return;
      }
      const book = parseNotebook(tab.state.sliceDoc());
      chooseEnvironment(tab, book);
      $("notebook-title").textContent = book.title + " · " + book.cells.length + " " + t("cellules", "cells");
      const state = session(tab.name);
      state.python = book.python;
      if (book.truncated) body.append(element("p", t("Aperçu limité aux 1 000 premières cellules.", "Preview limited to the first 1,000 cells."), "group-label"));
      for (const cell of book.cells) {
        const article = element("article", "", "notebook-cell");
        const header = element("header", "", "notebook-cell-header");
        const count = element("span", cell.execution == null ? "" : "[" + cell.execution + "]", "linked-meta");
        header.append(element("strong", String(cell.index + 1) + " · " + cell.type), count);
        const result = element("div");
        const content = element(cell.type === "markdown" ? "div" : "pre", cell.source);
        const edit = button("✎", () => { editCell(tab, cell, content).focus(); }, "icon",
          t("Modifier la cellule", "Edit cell"));
        edit.dataset.editCell = String(cell.index);
        header.append(edit);
        if (cell.type === "markdown") markdownCell(cell, content).catch(report);
        if (cell.type === "code") {
          const control = button("▶", () => run(tab, book, cell, result, count), "icon", t("Exécuter la cellule", "Run cell"));
          control.dataset.runCell = String(cell.index);
          header.append(control);
          const recent = state?.results.get(cell.index);
          if (recent?.cell.source === cell.source) {
            recent.into = result;
            recent.count = count;
            if (recent.execution != null) count.textContent = "[" + recent.execution + "]";
            outputs(result, recent.values);
          } else outputs(result, cell.outputs);
        }
        article.append(header, content, result);
        body.append(article);
        if (state?.edits.has(cell.index)) editCell(tab, cell, content);
      }
      renderState();
    } catch (error) {
      $("notebook-title").textContent = t("Notebook illisible", "Unreadable notebook");
      body.append(element("p", error.message));
    }
  }

  $("notebook-interrupt").onclick = () => {
    if (active) api("notebook/interrupt", { name: active.name }).catch(report);
  };
  $("notebook-stop").onclick = () => {
    const name = active?.name;
    if (name) stop(name);
  };
  environment.onchange = () => {
    if (!active) return;
    session(active.name).project = environment.value === "project";
    try { localStorage.setItem(environmentKey(active.name), environment.value); } catch {}
    renderState();
  };
  async function stop(name) {
    const state = sessions.get(name);
    if (!state?.kernel) return;
    try { await api("notebook/stop", { name }); }
    catch (error) { report(error); }
    finally { state.kernel = false; renderState(); }
  }

  return {
    view, clear, stop, running: () => [...sessions.values()].some((state) => state.kernel),
    close(name) { stop(name); sessions.delete(name); },
    hasDraft(name) { return Boolean(sessions.get(name)?.edits.size); },
    stateChanged: renderState,
    event(event) {
      if (event.type === "notebook-error") { report(Error(event.message)); return; }
      if (event.type === "notebook-stopped") {
        const state = sessions.get(event.name);
        if (state) state.kernel = false;
        renderState();
        return;
      }
      const record = running.get(event.id);
      if (!record || record.finished) return;
      if (event.output.clear) {
        record.values.length = 0;
        record.into.replaceChildren();
      } else if (record.values.length < 100) {
        record.values.push(event.output);
        const node = outputNode(event.output);
        if (node) record.into.append(node);
      }
    },
  };
}
