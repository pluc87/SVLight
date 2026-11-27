import { $, button, element, report } from "./dom.js";
import { t } from "./i18n.js";
import { newNotebookCell } from "./file-creation.js";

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
  if (output.output_type === "stream") return element("pre",
    sourceText(output.text).slice(0, 48_000).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ""), "notebook-output");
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
  const matches = cell.id ? notebook.cells.filter((candidate) => candidate?.id === cell.id) : [];
  const entry = cell.id ? (matches.length === 1 ? matches[0] : undefined) : notebook.cells[cell.index];
  if (!entry || entry.cell_type !== cell.type || sourceText(entry.source) !== cell.source) {
    throw Error(t("Cette cellule a changé depuis son ouverture.", "This cell changed after it was opened."));
  }
  change(entry);
  return formatNotebook(notebook, text);
}

function formatNotebook(notebook, text) {
  const indentation = (text.match(/\r?\n([ \t]+)"/)?.[1] || " ").slice(0, 8);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return JSON.stringify(notebook, null, indentation).replaceAll("\n", newline) + (/\r?\n$/.test(text) ? newline : "");
}

export function notebookPanel({ api, trusted, root, commit, openReference }) {
  const pane = $("notebook-pane");
  const body = $("notebook-cells");
  const environment = $("notebook-environment");
  const cellStatus = $("status-cell");
  const kernelStatus = $("notebook-state");
  const addCode = $("notebook-add-code");
  const addMarkdown = $("notebook-add-markdown");
  let active;
  const running = new Map();
  const sessions = new Map();

  function clear() {
    active = null;
    cellStatus.hidden = kernelStatus.hidden = environment.hidden = true;
    pane.hidden = true;
    body.replaceChildren();
  }

  function outputs(into, values) {
    into.replaceChildren(...values.slice(0, 100).map(outputNode).filter(Boolean));
  }

  function session(name) {
    if (!sessions.has(name)) {
      let selected = "default";
      try { selected = localStorage.getItem(environmentKey(name)) || selected; } catch {}
      sessions.set(name, { results: new Map(), edits: new Set(), draftRevision: 0, kernel: false, environment: selected });
    }
    return sessions.get(name);
  }
  const environmentKey = (name) => "vslight.notebookEnvironment:" + JSON.stringify([root(), name]);

  function renderCell(state) {
    cellStatus.hidden = !state?.total;
    if (state?.total) cellStatus.textContent = t("Cellule", "Cell") + " " + ((state.selected ?? 0) + 1) + "/" + state.total;
  }

  function pickCell(event) {
    const index = event.target.closest("[data-cell-index]")?.dataset.cellIndex;
    const state = sessions.get(active?.name);
    if (index == null || !state) return;
    state.selected = Number(index);
    renderCell(state);
  }
  body.addEventListener("pointerdown", pickCell);
  body.addEventListener("focusin", pickCell);

  function draftFor(state, tab, cell) {
    return [...state.edits].find((draft) => draft.source === cell.source && draft.type === cell.type &&
      (cell.id ? draft.id === cell.id : !draft.id && draft.index === cell.index && draft.document === tab.state.doc));
  }

  function removeDraft(state, draft) {
    state.edits.delete(draft);
    state.draftRevision++;
  }

  function renderState() {
    const state = sessions.get(active?.name);
    const editing = (control) => Boolean(control.closest(".notebook-cell")?.querySelector(".notebook-edit"));
    const busy = state?.ticket != null;
    for (const control of body.querySelectorAll("[data-run-cell]")) {
      control.disabled = busy || !trusted() || editing(control) ||
        Boolean(state?.python && state.environment !== "default" && !state.available);
    }
    for (const control of body.querySelectorAll("[data-edit-cell]")) {
      control.disabled = editing(control);
    }
    environment.disabled = Boolean(state?.kernel) || !trusted();
    $("notebook-interrupt").disabled = !busy || !trusted();
    $("notebook-stop").disabled = !state?.kernel || !trusted();
    kernelStatus.textContent = busy ? t("Cellule en cours…", "Cell running…") :
      state?.kernel ? t("Noyau actif", "Kernel running") : "";
    kernelStatus.hidden = !kernelStatus.textContent || Boolean(active?.notebookDiff);
    if (!active?.notebookDiff) renderCell(state);
  }

  async function run(tab, book, cell, into, count) {
    const state = session(tab.name);
    if (!trusted() || state.ticket) return;
    const id = crypto.randomUUID();
    const record = { state, cell, values: [], into, count };
    const document = tab.state.doc;
    state.ticket = id;
    state.kernel = true;
    state.results.set(cell.index, record);
    running.set(id, record);
    outputs(into, []);
    renderState();
    try {
      const result = await api("notebook/run", { name: tab.name, id, kernel: book.kernel, code: cell.source,
        environment: book.python && state.environment !== "default" ? state.environment : null });
      record.execution = result.execution;
      record.finished = true;
      record.values = result.outputs || [];
      outputs(record.into, record.values);
      record.count.textContent = result.execution == null ? "" : "[" + result.execution + "]";
      if (!cell.id && tab.state.doc !== document) {
        throw Error(t("Cette cellule a changé depuis son ouverture."));
      }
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
      if (!record.finished) {
        record.values.push({ output_type: "error", evalue: error.message });
        outputs(record.into, record.values);
      }
      report(error);
    } finally {
      running.delete(id);
      if (state.ticket === id) state.ticket = undefined;
      renderState();
    }
  }

  async function markdownCell(cell, into, name) {
    const { markdown } = await import("./markdown.js");
    into.replaceChildren(markdown(cell.source, root(), (reference) => openReference({ ...reference, from: name })));
  }

  function editCell(tab, cell, into, existing) {
    const state = session(tab.name);
    const draft = existing || {
      id: cell.id, index: cell.index, source: cell.source, type: cell.type, text: cell.source,
      document: cell.id ? undefined : tab.state.doc,
    };
    if (!existing) {
      state.edits.add(draft);
      state.draftRevision++;
    }
    const form = element("div", "", "notebook-edit");
    const field = element("textarea");
    field.rows = Math.max(3, Math.min(15, cell.source.split("\n").length));
    field.spellcheck = false;
    field.ariaLabel = t("Contenu de la cellule", "Cell content");
    field.value = draft.text;
    field.oninput = () => {
      draft.text = field.value;
      state.draftRevision++;
    };
    const actions = element("div", "", "notebook-edit-actions");
    actions.append(button(t("Appliquer", "Apply"), async () => {
      try {
        if (!draft.id && draft.document !== tab.state.doc) {
          throw Error(t("Cette cellule a changé depuis son ouverture."));
        }
        await commit(tab, updateCell(tab.state.sliceDoc(), cell, (entry) => {
          entry.source = Array.isArray(entry.source) ? draft.text.match(/[^\n]*\n|[^\n]+$/g) || [] : draft.text;
        }));
        removeDraft(state, draft);
        if (active === tab) view(tab);
      } catch (error) { report(error); }
    }, "primary"), button(t("Annuler", "Cancel"), () => {
      removeDraft(state, draft);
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
    const { environments } = await api("notebook/environment", { name: tab.name }).catch(() => ({ environments: [] }));
    if (active !== tab) return;
    if (state.environment === "project" && environments.length) {
      state.environment = environments[0].name;
      try { localStorage.setItem(environmentKey(tab.name), state.environment); } catch {}
    }
    state.environments = environments;
    const options = [new Option(book.title, "default")];
    for (const { name, path } of environments) {
      const option = new Option(name, name);
      option.title = path;
      options.push(option);
    }
    if (state.environment !== "default" && !environments.some(({ name }) => name === state.environment)) {
      const unavailable = new Option(state.environment + " · " + t("introuvable", "missing"), state.environment);
      unavailable.disabled = true;
      options.push(unavailable);
    }
    environment.replaceChildren(...options);
    environment.value = state.environment;
    environment.hidden = false;
    updateEnvironment(state);
    renderState();
  }

  function updateEnvironment(state) {
    environment.title = state.environments?.find(({ name }) => name === state.environment)?.path ||
      t("Environnement du noyau", "Kernel environment");
    state.available = state.environments?.some(({ name }) => name === state.environment) ?? false;
  }

  function view(tab) {
    active = tab;
    pane.hidden = false;
    body.replaceChildren();
    const diff = Boolean(tab.notebookDiff);
    $("notebook-stop").hidden = $("notebook-interrupt").hidden = diff;
    addCode.hidden = addMarkdown.hidden = diff;
    environment.hidden = true;
    kernelStatus.hidden = cellStatus.hidden = true;
    kernelStatus.textContent = "";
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
      state.total = book.cells.length;
      state.selected = Math.min(state.selected ?? 0, Math.max(0, state.total - 1));
      if (book.truncated) body.append(element("p", t("Aperçu limité aux 1 000 premières cellules.", "Preview limited to the first 1,000 cells."), "group-label"));
      const attached = new Set();
      for (const cell of book.cells) {
        const article = element("article", "", "notebook-cell");
        article.dataset.cellIndex = cell.index;
        const header = element("header", "", "notebook-cell-header");
        const count = element("span", cell.execution == null ? "" : "[" + cell.execution + "]", "linked-meta");
        header.append(element("strong", String(cell.index + 1) + " · " + cell.type), count);
        const result = element("div");
        const content = element(cell.type === "markdown" ? "div" : "pre", cell.source);
        const edit = button("✎", () => { editCell(tab, cell, content).focus(); }, "icon",
          t("Modifier la cellule", "Edit cell"));
        edit.dataset.editCell = String(cell.index);
        header.append(edit);
        if (cell.type === "markdown") markdownCell(cell, content, tab.name).catch(report);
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
        const draft = draftFor(state, tab, cell);
        if (draft && !attached.has(draft)) {
          attached.add(draft);
          editCell(tab, cell, content, draft);
        }
      }
      for (const draft of state.edits) {
        if (attached.has(draft)) continue;
        const recovery = element("section", "", "notebook-cell");
        const label = t("Brouillon à récupérer. La cellule d’origine a changé.");
        const field = element("textarea");
        field.value = draft.text;
        field.readOnly = true;
        field.ariaLabel = label;
        recovery.append(element("p", label), field, button(t("Ignorer le brouillon"), () => {
          removeDraft(state, draft);
          view(tab);
        }, "outline"));
        body.append(recovery);
      }
      renderState();
    } catch (error) {
      addCode.hidden = addMarkdown.hidden = true;
      $("notebook-title").textContent = t("Notebook illisible", "Unreadable notebook");
      body.append(element("p", error.message));
    }
  }

  async function addCell(type) {
    const tab = active;
    if (!tab || tab.notebookDiff) return;
    const state = session(tab.name);
    const text = tab.state.sliceDoc();
    const notebook = JSON.parse(text);
    if (notebook.cells.length >= maxCells) {
      throw Error(t("Limite de 1 000 cellules atteinte.", "The 1,000-cell limit has been reached."));
    }
    const cell = newNotebookCell(type);
    if (notebook.nbformat_minor < 5) delete cell.id;
    notebook.cells.push(cell);
    state.selected = notebook.cells.length - 1;
    await commit(tab, formatNotebook(notebook, text));
    if (active === tab) {
      view(tab);
      body.querySelector('[data-edit-cell="' + state.selected + '"]')?.click();
    }
  }
  addCode.onclick = () => addCell("code").catch(report);
  addMarkdown.onclick = () => addCell("markdown").catch(report);

  $("notebook-interrupt").onclick = () => {
    if (active) api("notebook/interrupt", { name: active.name }).catch(report);
  };
  $("notebook-stop").onclick = () => {
    const name = active?.name;
    if (name) stop(name);
  };
  environment.onchange = () => {
    if (!active) return;
    const state = session(active.name);
    state.environment = environment.value;
    updateEnvironment(state);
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
    draftRevision(name) { return sessions.get(name)?.draftRevision || 0; },
    discardDrafts(name) {
      const state = sessions.get(name);
      if (!state) return;
      state.edits.clear();
      state.draftRevision++;
    },
    moveDrafts(from, to) {
      const original = sessions.get(from.name);
      if (!original?.edits.size) return;
      const destination = session(to.name);
      for (const draft of original.edits) {
        destination.edits.add({
          ...draft, document: draft.document === from.state.doc ? to.state.doc : draft.document,
        });
      }
      destination.draftRevision++;
      original.edits.clear();
      original.draftRevision++;
    },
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
