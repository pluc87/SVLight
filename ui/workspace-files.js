import { $, element, button, basename, query, status, report, confirmAction, tabNode } from "./dom.js";
import { reviewLine, reviewNotes } from "./review-notes.js";
import { fileSplit } from "./file-split.js";
import { t } from "./i18n.js";
import { languageFor } from "./language-services.js";

export function workspaceFiles({ api, workspace, quickAction, searchProject, semanticNavigation, refreshGit, sendReview, layoutChanged, lsp }) {
  let activeFile;
  let editor;
  let editorModule;
  let notebooks;
  let wrap = false;
  try { wrap = localStorage.getItem("vslight.lineWrap") === "true"; } catch {}
  function renderWrap() {
    $("line-wrap").setAttribute("aria-pressed", String(wrap));
    $("editor-panes").classList.toggle("wrap-lines", wrap);
  }
  $("line-wrap").onclick = () => {
    wrap = !wrap;
    try { localStorage.setItem("vslight.lineWrap", String(wrap)); } catch {}
    renderWrap();
    if (editor) editorModule.setLineWrap(editor, wrap);
    splitView.wrap(wrap);
  };
  renderWrap();
  const isNotebook = (name) => /\.ipynb$/i.test(name || "");
  const tabs = new Map();
  const directories = new Set();
  let watchUpdate = Promise.resolve();
  let registerTimer;
  let watchTimer;
  const changedOnDisk = new Set();
  let markersRevision = 0;

  async function gitMarks() {
    const active = editor;
    const tab = tabs.get(activeFile);
    const revision = ++markersRevision;
    if (!active || !tab?.state) return;
    const result = workspace()?.trusted && workspace().gitEnabled
      ? await api("git/gutter", { name: tab.name }).catch(() => null) : null;
    if (active === editor && revision === markersRevision) editorModule.markGit(active, result);
  }

  function watchFiles() {
    clearTimeout(registerTimer);
    registerTimer = setTimeout(() => {
      const names = [...tabs.values()].filter((tab) => tab.state).map((tab) => tab.name).slice(0, 256);
      watchUpdate = watchUpdate.catch(() => {}).then(() => api("files/watch", { names }));
      watchUpdate.then(() => diskChanged(names)).catch(report);
    }, 75);
  }

  function diskChanged(names) {
    for (const name of names) if (tabs.get(name)?.state) changedOnDisk.add(name);
    if (!changedOnDisk.size) return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      for (const name of changedOnDisk) checkDisk(tabs.get(name)).catch(report);
      changedOnDisk.clear();
    }, 180);
  }

  function cursorOf(state) {
    const { head } = state.selection.main;
    const line = state.doc.lineAt(head);
    return { line: line.number, column: head - line.from + 1 };
  }

  function positionAt(state, { line, column }) {
    const row = state.doc.line(Math.max(1, Math.min(state.doc.lines, line)));
    return Math.min(row.from + Math.max(0, column - 1), row.to);
  }

  async function reloadDisk(tab, file, previous, revision) {
    const clean = await editorModule.createState(tab.title, file.text, tab.update);
    if (tabs.get(tab.name) !== tab || tab.diskRevision !== revision || tab.state.doc !== previous) return;
    const anchor = positionAt(clean, cursorOf(tab.state));
    const scroll = activeFile === tab.name ? editor.scrollDOM.scrollTop : tab.scroll;
    tab.state = clean.update({ selection: { anchor } }).state;
    tab.cleanDoc = clean.doc;
    tab.version = file.version;
    tab.dirty = false;
    tab.conflict = undefined;
    tab.scroll = scroll;
    splitView.reload(tab);
    if (activeFile === tab.name) selectFile(tab.name, false);
    else if (tabs.get(activeFile)?.markdown === tab.name) renderMarkdown(activeFile, tabs.get(activeFile));
    else renderFileTabs();
  }

  async function checkDisk(tab) {
    if (!tab || tab.saving) return;
    const revision = tab.diskRevision = (tab.diskRevision || 0) + 1;
    const file = await api("file" + query({ name: tab.name })).catch(() => null);
    if (tabs.get(tab.name) !== tab || tab.diskRevision !== revision || tab.saving) return;
    if (file?.version === tab.version) {
      if (tab.conflict) { tab.conflict = undefined; renderConflict(); }
      return;
    }
    if (!file || tab.dirty) {
      tab.conflict = { file };
      renderConflict();
      return;
    }
    await reloadDisk(tab, file, tab.state.doc, revision);
    if (tab.dirty && tab.version !== file.version && tab.diskRevision === revision) diskChanged([tab.name]);
  }

  function renderConflict() {
    const tab = tabs.get(activeFile);
    const conflict = tab?.conflict;
    $("disk-conflict").hidden = !conflict;
    $("save").disabled = !tab?.dirty || Boolean(conflict);
    $("disk-conflict-text").textContent = conflict?.file
      ? t("Le fichier a changé sur disque.") : t("Le fichier est indisponible sur disque.");
    $("disk-compare").hidden = $("disk-reload").hidden = !conflict?.file;
  }

  $("disk-compare").onclick = () => {
    const tab = tabs.get(activeFile);
    if (!tab?.conflict?.file) return;
    splitView.snapshot(tab, tab.conflict.file.text);
  };
  $("disk-reload").onclick = async () => {
    const tab = tabs.get(activeFile);
    if (!tab?.conflict?.file || (tab.dirty && !await confirmAction("Recharger le fichier et abandonner les modifications de cet onglet ?"))) return;
    const revision = tab.diskRevision = (tab.diskRevision || 0) + 1;
    const previous = tab.state.doc;
    try {
      const file = await api("file" + query({ name: tab.name }));
      await reloadDisk(tab, file, previous, revision);
    } catch (error) { report(error); }
  };
  window.addEventListener("focus", () => diskChanged(tabs.keys()));
  document.addEventListener("vslight:languagechange", renderConflict);
  async function tree(name = "") {
    const entries = await api("files" + query({ name }));
    const list = element("ul");
    for (const entry of entries) {
      const full = name ? name + "/" + entry.name : entry.name;
      const row = element("li");
      const expanded = directories.has(full);
      const icon = element("span", entry.directory ? (expanded ? "▾" : "▸") : "·", "file-icon");
      const toggle = button("", async (event) => {
        try {
          if (!entry.directory) {
            await (event.altKey ? splitView.open(full) : openFile(full));
            return;
          }
          if (directories.delete(full)) {
            row.querySelector("ul")?.remove();
          } else {
            directories.add(full);
            row.append(await tree(full));
          }
        } catch (error) {
          directories.delete(full);
          report(error);
        }
        icon.textContent = directories.has(full) ? "▾" : "▸";
        if (entry.directory) toggle.setAttribute("aria-expanded", directories.has(full));
      }, "tree-row", full);
      if (entry.directory) toggle.setAttribute("aria-expanded", expanded);
      else toggle.oncontextmenu = (event) => splitView.context(event, full);
      toggle.dataset.path = full;
      toggle.classList.toggle("active", activeFile === full);
      toggle.append(icon, element("span", entry.name));
      row.append(toggle);
      list.append(row);
      if (entry.directory && expanded) row.append(await tree(full));
    }
    return list;
  }

  async function refreshFiles() {
    $("files").replaceChildren(await tree());
  }

  function renderFileTabs() {
    $("file-tabs").replaceChildren(...Array.from(tabs, ([id, tab]) => {
      const node = tabNode((tab.dirty ? "● " : "") + tab.title, activeFile === id,
        () => selectFile(id), () => closeFile(id), tab.name);
      if (tab.state) node.oncontextmenu = (event) => splitView.context(event, tab.name);
      return node;
    }));
    for (const row of $("files").querySelectorAll(".tree-row")) {
      row.classList.toggle("active", row.dataset.path === activeFile);
    }
    $("save").disabled = !tabs.get(activeFile)?.dirty || Boolean(tabs.get(activeFile)?.conflict);
    splitView.sync();
  }

  async function loadFile(name) {
    if (!tabs.has(name)) {
      const [file, module] = await Promise.all([api("file" + query({ name })), import("./editor.js")]);
      editorModule = module;
      const tab = { name, title: basename(name), version: file.version };
      tab.update = (update) => {
        tab.state = update.state;
        if (update.selectionSet) layoutChanged();
        if (update.docChanged) {
          lsp.changed(tab.name);
          splitView.update(tab, update);
          const dirty = !update.state.doc.eq(tab.cleanDoc);
          if (tab.dirty !== dirty) {
            tab.dirty = dirty;
            renderFileTabs();
          }
        }
      };
      tab.state = await module.createState(tab.title, file.text, tab.update);
      tab.cleanDoc = tab.state.doc;
      if (!tabs.has(name)) {
        tabs.set(name, tab);
        watchFiles();
      }
    }
    return tabs.get(name);
  }

  async function openFile(name) {
    await loadFile(name);
    selectFile(name);
  }

  async function openReference({ name, absolute, line, column }) {
    try {
      const file = absolute ? await api("resolve-file", { name }) : name;
      await openFile(file);
      if (line && editor) editorModule.reveal(editor, line, column);
    } catch (error) {
      report(error);
    }
  }

  async function openDiff(name, layer, untracked) {
    const id = `diff:${layer}:${name}`;
    const diff = await api("diff" + query({ name, layer, ...(untracked ? { untracked: 1 } : {}) }));
    const notebookDiff = isNotebook(name) ? await api("notebook/diff", { name, layer }).catch(() => null) : null;
    tabs.set(id, { name, layer, untracked, notebookDiff, title: `${basename(name)} · ${layer === "index" ? "index" : "diff"}`, diff });
    selectFile(id);
  }

  function renderDiff(diff) {
    const tab = tabs.get(activeFile);
    const lines = (diff || "Aucun changement à afficher.").split("\n", 6001);
    const fragment = document.createDocumentFragment();
    let oldLine;
    let newLine;
    let hunkIndex = 0;
    for (const line of lines.slice(0, 6000)) {
      if (line.startsWith("diff --git ")) {
        oldLine = newLine = undefined;
        const destination = line.lastIndexOf(" b/");
        fragment.append(element("span", destination === -1 ? line.slice(11) : line.slice(destination + 3), "diff-file"));
        continue;
      }
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        const row = element("span", line, "hunk diff-meta diff-hunk");
        const index = hunkIndex++;
        if (tab?.blockActions) row.append(...tab.blockActions(index, Math.max(1, newLine), Math.max(1, newLine + Number(hunk[3] ?? 1) - 1)));
        if (tab?.layer && !tab.untracked) {
          const apply = button(tab.layer === "index" ? t("Retirer ce bloc", "Unstage hunk") : t("Indexer ce bloc", "Stage hunk"), async () => {
            apply.disabled = true;
            try {
              const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(diff));
              const digest = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
              await api("git/hunk", { name: tab.name, layer: tab.layer, index, digest });
              tab.diff = await api("diff" + query({ name: tab.name, layer: tab.layer }));
              if (tabs.get(activeFile) === tab) renderDiff(tab.diff);
              await refreshGit();
            } catch (error) { report(error); }
            finally { apply.disabled = false; }
          }, "outline");
          row.append(apply);
        }
        fragment.append(row);
        continue;
      }
      if (oldLine === undefined || ![" ", "+", "-"].includes(line[0])) {
        if (line) fragment.append(element("span", line, "diff-meta"));
        continue;
      }
      const change = { "+": "added", "-": "removed" }[line[0]] || "";
      const row = element("span", "", "diff-line " + change);
      if (change !== "added") row.dataset.old = oldLine++;
      if (change !== "removed") row.dataset.new = newLine++;
      row.append(element("code", line || " "));
      fragment.append(row);
    }
    if (lines.length > 6000) fragment.append(element("span", "Aperçu limité à 6 000 lignes.", "diff-meta"));
    $("diff").replaceChildren(fragment);
  }

  const isMarkdown = (name) => /\.(md|markdown|mdown|mkd)$/i.test(name || "");

  function openMarkdownPreview() {
    const source = tabs.get(activeFile);
    if (!source?.state || !isMarkdown(source.name)) return;
    const id = "markdown:" + activeFile;
    tabs.set(id, { name: source.name, title: basename(source.name) + " · Aperçu", markdown: activeFile });
    selectFile(id);
  }

  async function renderMarkdown(id, tab) {
    const preview = $("markdown-preview");
    preview.textContent = "Chargement…";
    try {
      const text = tabs.get(tab.markdown)?.state?.doc.toString() || "";
      const { markdown } = await import("./markdown.js");
      if (activeFile !== id || tabs.get(id) !== tab) return;
      const review = /^revue-\d{4}-\d{2}-\d{2}(?:-\d+)?\.md$/.test(tab.name);
      preview.replaceChildren(markdown(text, review ? workspace().root : undefined, review ? openReference : undefined));
    } catch (error) {
      if (activeFile === id) preview.textContent = error.message;
    }
  }

  function selectFile(id, focus = true) {
    const old = tabs.get(activeFile);
    if (editor && old && id !== activeFile) old.scroll = editor.scrollDOM.scrollTop;
    activeFile = id;
    const tab = tabs.get(id);
    const notebook = Boolean(tab?.notebookDiff || tab?.state && isNotebook(tab.name));
    const notebookView = notebook && !tab.rawNotebook;
    const code = Boolean(tab?.state) && !notebookView;
    if (editor) {
      lsp.attach();
      editor.destroy();
      editor = undefined;
    }
    $("editor-empty").hidden = Boolean(tab);
    $("line-wrap").hidden = !tab;
    $("code").hidden = $("encoding").hidden = !code;
    $("save").hidden = !tab?.state;
    $("diff").hidden = !tab || code || notebookView || Boolean(tab.markdown);
    $("notebook-toggle").hidden = !notebook;
    $("notebook-toggle").ariaLabel = $("notebook-toggle").title = notebookView
      ? (tab.notebookDiff ? t("Afficher le diff JSON", "Show JSON diff") : t("Afficher le JSON du notebook", "Show notebook JSON"))
      : t("Afficher les cellules du notebook", "Show notebook cells");
    notebooks?.clear();
    $("markdown-preview").hidden = !tab?.markdown;
    $("markdown-open").hidden = !code || !isMarkdown(tab.name);
    $("breadcrumb").hidden = !tab;
    if (tab) {
      $("breadcrumb").textContent = tab.name;
      if (notebookView) {
        import("./notebook.js").then(({ notebookPanel }) => {
          if (tabs.get(activeFile) !== tab || tab.rawNotebook) return;
          notebooks ??= notebookPanel({ api, trusted: () => workspace()?.trusted, root: () => workspace()?.root,
            commit: commitNotebook });
          notebooks.view(tab);
        }).catch(report);
      } else if (code) {
        editor = editorModule.mount(tab.state, $("code"), {
          searchProject,
          annotate: (state, offset) => reviewPanel.annotate(tab.name, state, offset),
          codeAction: (kind, context) => {
            if (workspace()?.trusted) quickAction(kind, context, id, tab.name);
            else status("Les actions IA nécessitent un dossier de confiance.", true);
          },
          semanticNavigation: languageFor(tab.name) ?
            (action, offset, text) => semanticNavigation(id, action, offset, text) : undefined,
          lsp: languageFor(tab.name) ? (action, offset, view) => lsp.query(tab.name, action, offset, view) : undefined,
          wrap,
        });
        lsp.attach(tab.name, editor, editorModule);
        editorModule.markReview(editor, reviewPanel.forFile(tab.name));
        gitMarks();
        if (tab.scroll) editor.scrollDOM.scrollTop = tab.scroll;
        if (focus) editor.focus();
      } else {
        if (tab.markdown) renderMarkdown(id, tab);
        else renderDiff(tab.diff);
      }
    }
    $("editor-body").scrollTop = 0;
    renderFileTabs();
    renderConflict();
    layoutChanged();
    reviewPanel.render();
  }

  $("notebook-toggle").onclick = () => {
    const tab = tabs.get(activeFile);
    if (tab) {
      tab.rawNotebook = !tab.rawNotebook;
      selectFile(activeFile);
    }
  };

  async function closeFile(id) {
    if ((tabs.get(id)?.dirty || notebooks?.hasDraft(id)) &&
        !(await confirmAction("Fermer ce fichier avec des modifications non enregistrées ?"))) return;
    if (tabs.get(id)?.state) {
      if (isNotebook(id)) notebooks?.close(id);
      lsp.close(id);
      tabs.delete(id);
      watchFiles();
    }
    else tabs.delete(id);
    tabs.delete("markdown:" + id);
    if (activeFile === id || activeFile === "markdown:" + id) selectFile(Array.from(tabs.keys()).at(-1));
    else renderFileTabs();
    layoutChanged();
  }

  async function commitNotebook(tab, text, persist = false) {
    if (tabs.get(tab.name) !== tab) throw Error(t("Le notebook a été fermé.", "The notebook was closed."));
    const insert = tab.state.toText(text.replaceAll("\r\n", "\n").replaceAll("\n", tab.state.lineBreak));
    if (!tab.state.doc.eq(insert)) {
      const changes = { from: 0, to: tab.state.doc.length, insert };
      if (activeFile === tab.name && editor) editor.dispatch({ changes });
      else tab.update(tab.state.update({ changes }));
    }
    if (persist) return save(tab);
  }

  async function save(tab = tabs.get(activeFile)) {
    if (!tab || tab.conflict) return false;
    while (tab.saving) await tab.saving;
    if (!tab.dirty) return true;
    if (tab.conflict) return false;
    const document = tab.state.doc;
    const text = tab.state.sliceDoc();
    tab.saving = (async () => {
      try {
      const result = await api("save", { name: tab.name, text, version: tab.version });
      tab.version = result.version;
      tab.cleanDoc = document;
      tab.dirty = !tab.state.doc.eq(document);
      renderFileTabs();
      status(`${tab.name} enregistré`);
        refreshGit().catch(report);
        return true;
      } catch (error) {
        report(error);
        return false;
      } finally {
        tab.saving = undefined;
        diskChanged([tab.name]);
      }
    })();
    return tab.saving;
  }

  const reviewPanel = reviewNotes({
    root: () => workspace()?.root,
    canAnnotate: () => Boolean(editor),
    sendReview,
    mark() {
      if (editor) editorModule.markReview(editor, reviewPanel.forFile(tabs.get(activeFile).name));
      splitView.mark();
    },
    async reveal(note) {
      await openFile(note.name);
      if (!editor && isNotebook(note.name)) { tabs.get(note.name).rawNotebook = true; selectFile(note.name); }
      if (editor) editorModule.reveal(editor, reviewLine(editor.state.doc, note), 1);
    },
    async saveReport(date, text) {
      const { name } = await api("review/export", { date, text });
      status(name + " créé");
      await openFile(name);
      await refreshFiles();
      await refreshGit();
    },
    report,
  });
  $("review-add").onclick = () => {
    if (editor) reviewPanel.annotate(tabs.get(activeFile).name, editor.state);
  };
  const splitView = fileSplit({
    async load(name) {
      const tab = await loadFile(name);
      renderFileTabs();
      return tab;
    },
    module: () => editorModule,
    tabs, current: () => activeFile, annotate: reviewPanel.annotate, notes: reviewPanel.forFile, report,
    wrapped: () => wrap,
  });
  return { tabs, get activeFile() { return activeFile; }, renderFileTabs, refreshFiles, openFile, openReference, openDiff, renderDiff, openMarkdownPreview, isMarkdown, selectFile, save, reviewPanel, diskChanged, gitMarks,
    notebookEvent(event) { notebooks?.event(event); },
    notebookStateChanged() { notebooks?.stateChanged(); },
    notebookRunning() { return notebooks?.running() || false; },
    notebookHasDraft(name) { return notebooks?.hasDraft(name) || false; },
    snapshotLayout() {
      const savedTabs = [...tabs.values()].filter((tab) => tab.state).map((tab) => ({
        name: tab.name, ...cursorOf(tab.state), scroll: tab.name === activeFile && editor ? editor.scrollDOM.scrollTop : tab.scroll,
      }));
      return { tabs: savedTabs, active: tabs.get(activeFile)?.name, split: splitView.snapshotLayout() };
    },
    async restoreLayout(layout) {
      if (!Array.isArray(layout?.tabs)) return;
      for (const saved of layout.tabs.slice(0, 100)) {
        if (typeof saved.name !== "string") continue;
        try {
          const tab = await loadFile(saved.name);
          const line = Number.isSafeInteger(saved.line) ? saved.line : 1;
          const column = Number.isSafeInteger(saved.column) ? saved.column : 1;
          tab.state = tab.state.update({ selection: { anchor: positionAt(tab.state, { line, column }) } }).state;
          if (saved.scroll > 0) tab.scroll = saved.scroll;
        } catch { /* The file can have moved since the last window. */ }
      }
      selectFile(tabs.has(layout.active) ? layout.active : [...tabs.keys()].at(-1), false);
      await splitView.restoreLayout(layout.split);
    },
    openReview(turn, name, diff, blockActions) {
      const id = "turn:" + turn + ":" + name;
      tabs.set(id, { name, title: basename(name) + " · Revue", diff, blockActions });
      selectFile(id, false);
    },
    reveal(line, column) { if (editor) editorModule.reveal(editor, line, column); },
    apply(id, context, replacement) {
      const tab = tabs.get(id);
      if (!tab?.state?.doc.eq(context.doc)) return false;
      if (activeFile !== id) selectFile(id);
      const insert = editor.state.toText(replacement.replaceAll("\n", editor.state.lineBreak));
      editor.dispatch({ changes: { from: context.from, to: context.to, insert }, selection: { anchor: context.from + insert.length }, scrollIntoView: true, userEvent: "input" });
      editor.focus();
      return true;
    },
  };
}
