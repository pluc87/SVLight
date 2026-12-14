import { $, element, button, basename, query, status, report, confirmAction, modalChoice, tabNode } from "./dom.js";
import { reviewLine, reviewNotes } from "./review-notes.js";
import { fileSplit } from "./file-split.js";
import { t } from "./i18n.js";
import { languageFor } from "./language-services.js";
import { fileCreation } from "./file-creation.js";
import { diffComments } from "./diff-comments.js";
import { gitReviewView, reviewFiles } from "./git-review-view.js";
import { actionPopover, bindContextMenu } from "./action-popover.js";
import { configuredShortcut, copyMenuAction, selectionText } from "./context-menus.js";
import { editorStatus } from "./editor-status.js";
import { highlightWords, wordChanges } from "./diff-words.js";
import { explorerDrag } from "./explorer-drag.js";

export function workspaceFiles({ api, workspace, quickAction, reviewSettings, reviewScope, searchProject, semanticNavigation, refreshGit, sendReview, layoutChanged, lsp, showHistory, terminalHere }) {
  let activeFile;
  let editor;
  let editorModule;
  let notebooks;
  let wrap = false;
  let wordDiff = false;
  try { wordDiff = localStorage.getItem("vslight.diffWords") === "true"; } catch {}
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
  const imageFile = (name) => /\.(?:png|jpe?g|gif|webp|svg)$/i.test(name || "");
  const tabs = new Map();
  const closedTabs = [];
  const tabMenu = actionPopover();
  const tabOrder = () => [...tabs].sort(([, a], [, b]) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const directories = new Set();
  const create = fileCreation(api);
  const comments = diffComments({ api, workspace, settings: reviewSettings,
    async openExport(name) { await openFile(name); await refreshFiles(); await refreshGit(); } });
  const gitReview = gitReviewView({ api, settings: reviewSettings, scope: reviewScope, trusted: () => workspace()?.trusted });
  const diffTargets = new WeakMap();
  let createIn = "";
  let explorerRoot = "";
  let treeRevision = 0;
  let draftNumber = 0;
  let watchUpdate = Promise.resolve();
  let registerTimer;
  let watchTimer;
  let checkingDisk = false;
  const changedOnDisk = new Set();
  let markersRevision = 0;
  let blameEnabled = false;
  $("git-blame").onclick = () => {
    blameEnabled = !blameEnabled;
    $("git-blame").setAttribute("aria-pressed", String(blameEnabled));
    gitMarks().catch(report);
  };
  let navigation = 0;
  const beginNavigation = () => ++navigation;
  const hasEdits = (tab) => Boolean(tab?.dirty || notebooks?.hasDraft(tab?.name));

  async function gitMarks() {
    const active = editor;
    const tab = tabs.get(activeFile);
    const revision = ++markersRevision;
    const available = Boolean(active && tab?.state && !tab.draft && workspace()?.trusted && workspace().gitEnabled);
    $("git-blame").hidden = !available;
    if (!active) return;
    const doc = active.state.doc;
    const [result, blame] = await Promise.all([
      available ? api("git/gutter", { name: tab.name }).catch(() => null) : null,
      available && blameEnabled && !tab.dirty ? api("git/blame", { name: tab.name }).catch(() => []) : [],
    ]);
    if (active === editor && revision === markersRevision) {
      editorModule.markGit(active, result);
      if (active.state.doc === doc) editorModule.markBlame(active, blame);
    }
  }

  function watchFiles() {
    clearTimeout(registerTimer);
    registerTimer = setTimeout(() => {
      const names = [...tabs.values()].filter((tab) => tab.state && !tab.draft).map((tab) => tab.name).slice(0, 256);
      watchUpdate = watchUpdate.catch(() => {}).then(() => api("files/watch", { names }));
      watchUpdate.then(() => diskChanged(names)).catch(report);
    }, 75);
  }

  function diskChanged(names) {
    for (const name of names) if (tabs.get(name)?.state && !tabs.get(name).draft) changedOnDisk.add(name);
    if (!changedOnDisk.size) return;
    clearTimeout(watchTimer);
    watchTimer = setTimeout(checkChangedFiles, 180);
  }

  async function checkChangedFiles() {
    if (checkingDisk) return;
    checkingDisk = true;
    try {
      while (changedOnDisk.size) {
        const names = [...changedOnDisk].slice(0, 4);
        for (const name of names) changedOnDisk.delete(name);
        await Promise.all(names.map((name) => checkDisk(tabs.get(name)).catch(report)));
      }
    } finally {
      checkingDisk = false;
    }
  }

  function cursorOf(state) {
    const { head } = state.selection.main;
    const line = state.doc.lineAt(head);
    return { line: line.number, column: head - line.from + 1 };
  }

  const tools = editorStatus({
    active: () => ({ tab: tabs.get(activeFile), view: editor, module: editorModule }),
    workspace, save, terminalHere,
    activateTab(index) {
      const selected = tabOrder()[index];
      if (!selected) return false;
      selectFile(selected[0]);
      return true;
    },
    encodingChanged(tab, encoding) {
      tab.encoding = encoding;
      tab.dirty = true;
      renderFileTabs();
      renderConflict();
      renderEditorStatus();
    },
  });
  function renderEditorStatus() {
    tools.render();
    const tab = tabs.get(activeFile);
    const position = $("status-position");
    const language = $("status-language");
    position.hidden = !editor;
    language.hidden = !tab || Boolean(tab.notebookDiff || tab.state && isNotebook(tab.name) && !tab.rawNotebook);
    if (!language.hidden) language.textContent = tab.markdown ? "Markdown" :
      editorModule?.languageLabel(tab.title) || t("Texte brut", "Plain text");
    if (editor) {
      const { line, column } = cursorOf(editor.state);
      position.textContent = t("Lig.", "Ln") + " " + line + ", " + t("Col.", "Col") + " " + column;
    }
    const diagnostics = $("status-diagnostics");
    const counts = editor ? editorModule.problems(editor) : [];
    diagnostics.hidden = !counts.length;
    diagnostics.textContent = counts.map(([icon, count]) => icon + " " + count).join("  ");
    diagnostics.title = diagnostics.ariaLabel = t("Afficher les problèmes", "Show problems");
  }
  $("status-position").onclick = () => { if (editor) editorModule.goToLine(editor); };
  $("status-diagnostics").onclick = () => { if (editor) editorModule.openProblems(editor); };
  document.addEventListener("vslight:languagechange", renderEditorStatus);
  document.addEventListener("vslight:shortcutschange", () => { if (editor) editorModule.refreshShortcuts(editor); });
  document.addEventListener("vslight:appearancechange", () => {
    if (editor) editorModule.setSecretMask(editor);
    splitView.refreshAppearance();
  });

  function positionAt(state, { line, column }) {
    const row = state.doc.line(Math.max(1, Math.min(state.doc.lines, line)));
    return Math.min(row.from + Math.max(0, column - 1), row.to);
  }

  async function reloadDisk(tab, file, previous, revision, discardRevision) {
    const clean = await editorModule.createState(tab.title, file.text, tab.update, [workspace().root, tab.name]);
    if (tabs.get(tab.name) !== tab || tab.diskRevision !== revision || tab.state.doc !== previous ||
        (discardRevision === undefined ? hasEdits(tab) : (notebooks?.draftRevision(tab.name) || 0) !== discardRevision)) return false;
    if (discardRevision !== undefined) notebooks?.discardDrafts(tab.name);
    const anchor = positionAt(clean, cursorOf(tab.state));
    const scroll = activeFile === tab.name && editor ? editor.scrollDOM.scrollTop : tab.scroll;
    tab.state = clean.update({ selection: { anchor } }).state;
    tab.cleanDoc = clean.doc;
    tab.cleanEol = clean.lineBreak;
    tab.encoding = tab.cleanEncoding = file.encoding || "UTF-8";
    tab.version = file.version;
    tab.dirty = false;
    tab.conflict = undefined;
    tab.scroll = scroll;
    splitView.reload(tab);
    if (activeFile === tab.name) showFile(tab.name, false);
    else if (tabs.get(activeFile)?.markdown === tab.name) renderMarkdown(activeFile, tabs.get(activeFile));
    else renderFileTabs();
    return true;
  }

  async function checkDisk(tab) {
    if (!tab || tab.saving) return;
    const revision = tab.diskRevision = (tab.diskRevision || 0) + 1;
    const file = await api("file" + query({ name: tab.name, disk: 1 }));
    if (tabs.get(tab.name) !== tab || tab.diskRevision !== revision || tab.saving) return;
    if (file?.version === tab.version) {
      if (tab.conflict) { tab.conflict = undefined; renderConflict(); }
      return;
    }
    if (!file || hasEdits(tab)) {
      tab.conflict = { file };
      renderConflict();
      return;
    }
    await reloadDisk(tab, file, tab.state.doc, revision);
    if (hasEdits(tab) && tab.version !== file.version && tab.diskRevision === revision) diskChanged([tab.name]);
  }

  function renderConflict() {
    const tab = tabs.get(activeFile);
    const conflict = tab?.conflict;
    $("disk-conflict").hidden = !conflict;
    $("save").disabled = !(tab?.dirty || tab?.draft) || Boolean(conflict);
    $("disk-conflict-text").textContent = conflict?.file
      ? t("Le fichier a changé sur disque.") : t("Le fichier est indisponible sur disque.");
    $("disk-keep").hidden = $("disk-compare").hidden = $("disk-reload").hidden = !conflict?.file;
    $("disk-save-as").hidden = !conflict || Boolean(conflict.file);
  }

  $("disk-compare").onclick = () => {
    const tab = tabs.get(activeFile);
    if (!tab?.conflict?.file) return;
    splitView.snapshot(tab, tab.conflict.file.text);
  };
  $("disk-reload").onclick = async () => {
    const tab = tabs.get(activeFile);
    if (!tab?.conflict?.file || tab.saving) return;
    const previous = tab.state.doc;
    const draftRevision = notebooks?.draftRevision(tab.name) || 0;
    if (hasEdits(tab) && !await confirmAction(t("Recharger le fichier et abandonner les modifications de cet onglet ?"))) return;
    const revision = tab.diskRevision = (tab.diskRevision || 0) + 1;
    try {
      const file = await api("file" + query({ name: tab.name }));
      if (!await reloadDisk(tab, file, previous, revision, draftRevision)) {
        status(t("Le fichier ou le brouillon a changé. Réessaie de recharger."));
      }
    } catch (error) { report(error); }
  };
  $("disk-keep").onclick = () => {
    const tab = tabs.get(activeFile);
    if (tab?.conflict?.file) save(tab, tab.conflict).catch(report);
  };
  $("disk-save-as").onclick = () => {
    const tab = tabs.get(activeFile);
    if (tab?.conflict && !tab.conflict.file) createEntry("file", tab).catch(report);
  };
  window.addEventListener("focus", () => {
    const tab = tabs.get(activeFile);
    if (tab) diskChanged([tab.name]);
  });
  document.addEventListener("vslight:languagechange", renderConflict);
  const fileMenu = actionPopover();
  async function moveFileOnDisk(name, destination) {
    const tab = tabs.get(name);
    if (hasEdits(tab) || tab?.saving) throw Error(t("Enregistre d’abord tes fichiers ouverts."));
    const changes = workspace()?.trusted && lsp.running() && destination !== name
      ? await api("lsp/rename-preview", { from: name, name: destination }) : [];
    const dirty = changes.find((change) => hasEdits(tabs.get(change.name)));
    if (dirty) throw Error(t("Enregistre d’abord tes fichiers ouverts.") + " " + dirty.name);
    if (changes.length && !await confirmAction(t("Renommer le fichier et appliquer les mises à jour proposées par le LSP ?") +
      "\n\n" + changes.map(({ name }) => name).join("\n"))) return null;
    for (const change of changes) {
      const disk = await api("file" + query({ name: change.name }));
      if (hasEdits(tabs.get(change.name)) || disk.version !== change.version) {
        throw Error(t("Un fichier a changé depuis l’aperçu LSP.") + " " + change.name);
      }
    }
    if (hasEdits(tabs.get(name)) || tabs.get(name)?.saving) throw Error(t("Enregistre d’abord tes fichiers ouverts."));
    const result = await api("files/rename", { from: name, name: destination, version: tab?.version ?? changes.find((entry) => entry.name === name)?.version });
    const failed = [];
    for (const change of changes) {
      const target = change.name === name ? destination : change.name;
      try { await api("save", { ...change, name: target }); diskChanged([target]); }
      catch { failed.push(target); }
    }
    if (failed.length) status(t("Imports LSP à vérifier dans ces fichiers") + " · " + failed.join(", "), true);
    return result;
  }

  explorerDrag($("files"), transferFile, () => explorerRoot);
  async function transferFile(name, destination, folder, copy) {
    const tab = tabs.get(name);
    if (copy && (hasEdits(tab) || tab?.saving)) throw Error(t("Enregistre d’abord tes fichiers ouverts."));
    const result = copy
      ? await api("files/create", { name: destination, kind: "file", copyFrom: name })
      : await moveFileOnDisk(name, destination);
    if (!result) return;
    if (folder) directories.add(folder);
    createIn = folder;
    if (!copy && tab && tabs.get(name) === tab) {
      const wasActive = activeFile === name;
      await closeFiles([name, "markdown:" + name]);
      if (!tabs.has(name)) {
        if (wasActive) await openFile(destination);
        else if (tab.image) tabs.set(destination, { name: destination, title: basename(destination), image: true });
        else await loadFile(destination);
        const moved = tabs.get(destination);
        if (moved) moved.pinned = tab.pinned;
        renderFileTabs();
      }
    }
    await refreshFiles();
    await refreshGit();
    status(t(copy ? "Fichier copié" : "Fichier déplacé") + " · " + destination);
    return true;
  }

  let clipboard;
  function pasteActions(folder) {
    const item = clipboard;
    if (!item || item.owner !== workspace()) return [];
    const destination = [folder, basename(item.name)].filter(Boolean).join("/");
    if (destination === item.name && !item.copy) return [];
    return [[t("Coller") + " · " + basename(item.name), async () => {
      if (item !== clipboard || workspace() !== item.owner) return;
      if (destination === item.name) return duplicateFile(item.name, folder);
      if (await transferFile(item.name, destination, folder, item.copy) && !item.copy && clipboard === item) clipboard = undefined;
    }]];
  }

  async function duplicateFile(name, parent) {
    const tab = tabs.get(name);
    const text = tab?.dirty ? tab.state.sliceDoc() : undefined;
    const copyName = name.replace(/(\.[^./]+)?$/, (extension) => " - " + t("copie") + extension);
    const content = text === undefined ? { copyFrom: name } : { text };
    const result = await create("file", parent, null, { title: t("Dupliquer le fichier"), name: copyName,
      run: (destination) => api("files/create", { name: destination, kind: "file", ...content }) });
    if (result) { await refreshFiles(); await openFile(result.name); await refreshGit(); }
  }

  function collapseAll() {
    directories.clear();
    createIn = explorerRoot;
    return refreshFiles();
  }

  function showFileMenu(event, control, name, directory) {
    event.preventDefault();
    const current = workspace();
    if (!current) return;
    const parent = name.split("/").slice(0, -1).join("/");
    const absolute = current.platform === "windows"
      ? current.root.replace(/[\\/]+$/, "") + "\\" + name.replaceAll("/", "\\")
      : current.root.replace(/\/+$/, "") + "/" + name;
    const trusted = () => workspace() === current && current.trusted;
    const more = [
      copyMenuAction(t("Copier le nom"), basename(name)),
      ...(trusted() ? [
        ...(current.platform === "windows" ? [[t("Révéler dans l’Explorateur"), () => {
          if (trusted()) return api("shell/reveal", { name });
        }]] : []),
        [t("Terminal ici"), () => { if (trusted()) return terminalHere(directory ? name : parent); }],
      ] : []),
    ];
    const actions = [
      ...(directory ? [[directories.has(name) ? t("Replier") : t("Développer"), () => control.click()]] : [
        [t("Ouvrir le fichier", "Open file"), () => openFile(name)],
        [t("Ouvrir à droite"), () => splitView.open(name)],
        ...(isMarkdown(name) ? [[t("Aperçu Markdown"), async () => { if (await openFile(name)) openMarkdownPreview(); }]] : []),
        ...(trusted() ? [[t("Ouvrir hors de SVLight"), () => trusted() && openReference({ name, outside: true })]] : []),
      ]),
      null,
      copyMenuAction(t("Copier le chemin relatif"), name),
      copyMenuAction(t("Copier le chemin absolu"), absolute),
    ];
    if (directory) actions.push(null, ...entryActions(name), [t("Tout replier"), collapseAll]);
    else {
      more.push([t("Historique local"), () => showHistory(name)]);
      actions.push(null,
        [t("Couper"), () => { clipboard = { name, owner: current, copy: false }; }],
        [t("Copier"), () => { clipboard = { name, owner: current, copy: true }; }],
        ...pasteActions(parent),
        [t("Dupliquer le fichier"), () => duplicateFile(name, parent)]);
      actions.push([t("Renommer ou déplacer"), async () => {
        const tab = tabs.get(name);
        if (tab && hasEdits(tab)) throw Error(t("Enregistre d’abord tes fichiers ouverts."));
        const result = await create("file", parent, null, { title: t("Renommer ou déplacer"), name,
          run: (destination) => moveFileOnDisk(name, destination) });
        if (result) {
          if (tab) await closeFiles([name, "markdown:" + name]);
          await refreshFiles();
          await openFile(result.name);
          await refreshGit();
        }
      }]);
    }
    actions.push(null, [t("Autres actions", "More actions"), more]);
    fileMenu.open(control, name, actions, event);
  }

  function entryActions(directory) {
    const current = workspace();
    const createHere = (kind) => () => workspace() === current && createEntry(kind, undefined, directory);
    return [
      [t("Nouveau fichier"), createHere("file")],
      [t("Nouveau dossier"), createHere("directory")],
      ...pasteActions(directory),
    ];
  }

  $("files").tabIndex = 0;
  bindContextMenu($("files"), (event) => {
    if (event.target.closest(".tree-row")) return;
    event.preventDefault();
    const current = workspace();
    if (!current) return;
    const destination = explorerRoot;
    const title = t("Créer dans", "Create in") + " " + (destination || current.root);
    fileMenu.open($("files"), title, [
      ...entryActions(destination),
      null,
      [t("Tout replier"), collapseAll],
      [t("Actualiser"), refreshFiles],
    ], event, { heading: true });
  });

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
            createIn = name;
            await (event.altKey ? splitView.open(full) : openFile(full));
            return;
          }
          createIn = full;
          if (directories.delete(full)) {
            row.querySelector("ul")?.remove();
          } else {
            directories.add(full);
            toggle.disabled = true;
            try {
              row.append(await tree(full));
            } finally {
              toggle.disabled = false;
            }
          }
        } catch (error) {
          directories.delete(full);
          report(error);
        }
        icon.textContent = directories.has(full) ? "▾" : "▸";
        if (entry.directory) toggle.setAttribute("aria-expanded", directories.has(full));
      }, "tree-row", full);
      if (entry.directory) toggle.setAttribute("aria-expanded", expanded);
      bindContextMenu(toggle, (event) => showFileMenu(event, toggle, full, entry.directory));
      toggle.dataset.path = full;
      if (entry.directory) toggle.dataset.directory = full;
      else toggle.draggable = true;
      toggle.classList.toggle("active", activeFile === full);
      toggle.append(icon, element("span", entry.name));
      row.append(toggle);
      list.append(row);
      if (entry.directory && expanded) row.append(await tree(full));
    }
    return list;
  }

  async function refreshFiles() {
    const revision = ++treeRevision;
    const files = await tree(explorerRoot);
    if (revision === treeRevision) $("files").replaceChildren(files);
  }

  async function createEntry(kind, draft, destination = createIn) {
    const ticket = beginNavigation();
    if (!workspace()) {
      status(t("Ouvre un dossier de travail pour enregistrer le fichier.", "Open a workspace folder to save the file."), true);
      return false;
    }
    const directory = draft && !draft.draft ? draft.name.split("/").slice(0, -1).join("/") : destination;
    const result = await create(kind, directory, draft);
    if (!result) return false;
    const { name, version } = result;
    const parts = name.split("/");
    parts.pop();
    for (let index = 1; index <= parts.length; index++) directories.add(parts.slice(0, index).join("/"));
    createIn = kind === "directory" ? name : parts.join("/");
    if (kind === "directory") directories.add(name);
    if (kind !== "directory") {
      const saved = await loadFile(name);
      if (draft && tabs.get(draft.name) === draft && (saved.version !== version || hasEdits(saved))) {
        renderFileTabs();
        diskChanged([name]);
        status(t("Le nouveau fichier a changé. Le brouillon d’origine est conservé."), true);
        await refreshFiles();
        return false;
      }
      if (draft && tabs.get(draft.name) === draft) {
        const text = draft.state.sliceDoc().replace(/\r\n|\n/g, saved.state.lineBreak);
        if (text !== saved.state.sliceDoc()) {
          const changes = { from: 0, to: saved.state.doc.length, insert: saved.state.toText(text) };
          saved.update(saved.state.update({ changes }));
        }
        const anchor = positionAt(saved.state, cursorOf(draft.state));
        saved.state = saved.state.update({ selection: { anchor } }).state;
        if (!draft.draft) {
          saved.rawNotebook = draft.rawNotebook;
          notebooks?.moveDrafts(draft, saved);
          if (isNotebook(draft.name)) notebooks?.close(draft.name);
          lsp.close(draft.name);
        }
        tabs.delete(draft.name);
        tabs.delete("markdown:" + draft.name);
        watchFiles();
      }
      if (ticket === navigation) selectFile(name);
      else if (draft && (draft.name === activeFile || "markdown:" + draft.name === activeFile) && !tabs.has(activeFile)) {
        showFile(name, false);
      } else renderFileTabs();
    }
    await refreshFiles();
    refreshGit().catch(report);
    return true;
  }
  $("new-file").onclick = () => createEntry("file").catch(report);
  $("new-folder").onclick = () => createEntry("directory").catch(report);
  $("file-tabs").ondblclick = (event) => {
    if (event.target === event.currentTarget) newDraft().catch(report);
  };
  $("file-tabs").tabIndex = 0;
  bindContextMenu($("file-tabs"), (event) => {
    if (event.target.closest(".tab")) return;
    event.preventDefault();
    const destination = explorerRoot;
    tabMenu.open($("file-tabs"), t("Fichiers ouverts", "Open files"), [
      [t("Nouveau fichier vierge", "New blank file"), newDraft, true, false, configuredShortcut("newDraft")],
      [t("Nouveau notebook"), () => createEntry("notebook", undefined, destination), Boolean(workspace())],
      null,
      [t("Réouvrir le dernier onglet fermé"), reopenClosed, Boolean(closedTabs.length), false, configuredShortcut("reopen")],
    ], event);
  });

  function renderFileTabs() {
    $("file-tabs").replaceChildren(...tabOrder().map(([id, tab]) => {
      const node = tabNode((tab.dirty ? "● " : "") + (tab.pinned ? "◆ " : "") + tab.title, activeFile === id,
        () => selectFile(id), () => closeFiles([id]), tab.name);
      bindContextMenu(node, (event) => {
        event.preventDefault();
        const order = tabOrder().map(([key]) => key);
        const unpinned = (keys) => keys.filter((key) => !tabs.get(key)?.pinned);
        const other = unpinned(order.filter((key) => key !== id));
        const right = unpinned(order.slice(order.indexOf(id) + 1));
        const action = (keys) => () => closeFiles(keys);
        const actions = [
          [t("Fermer l’onglet", "Close tab"), action([id]), true, false,
            activeFile === id ? configuredShortcut("closeTab") : undefined],
          [t("Fermer les autres onglets"), action(other), Boolean(other.length)],
          [t("Fermer les onglets à droite"), action(right), Boolean(right.length)],
          null,
          [t(tab.pinned ? "Désépingler l’onglet" : "Épingler l’onglet"), () => {
            tab.pinned = !tab.pinned; renderFileTabs(); layoutChanged();
          }],
          [t("Ouvrir à droite"), () => splitView.open(tab.name), Boolean(tab.state && !tab.draft)],
          [t("Historique local"), () => showHistory(tab.name), Boolean(tab.state && !tab.draft)],
          [t("Réouvrir le dernier onglet fermé"), reopenClosed, Boolean(closedTabs.length), false, configuredShortcut("reopen")],
        ];
        tabMenu.open(event.target.closest("button") || node.firstElementChild, t("Actions de l’onglet"), actions, event);
      });
      return node;
    }));
    for (const row of $("files").querySelectorAll(".tree-row")) {
      row.classList.toggle("active", row.dataset.path === activeFile);
    }
    const tab = tabs.get(activeFile);
    $("save").disabled = !(tab?.dirty || tab?.draft) || Boolean(tab?.conflict);
    splitView.sync();
  }

  async function makeTab(name, title, text, version, draft = false, encoding = "UTF-8") {
    editorModule ??= await import("./editor.js");
    const tab = { name, title, version, draft, encoding, cleanEncoding: encoding, dirty: false };
    tab.update = (update) => {
      tab.state = update.state;
      if (update.selectionSet) layoutChanged();
      if (update.docChanged || update.startState.lineBreak !== update.state.lineBreak) {
        if (!tab.draft && update.docChanged) {
          lsp.changed(tab.name);
          splitView.update(tab, update);
        }
        const dirty = tab.encoding !== tab.cleanEncoding || update.state.lineBreak !== tab.cleanEol || !update.state.doc.eq(tab.cleanDoc);
        if (tab.dirty !== dirty) {
          tab.dirty = dirty;
          renderFileTabs();
        }
      }
      if (editor && update.view === editor && update.transactions.length) renderEditorStatus();
    };
    tab.state = await editorModule.createState(tab.title, text, tab.update, draft ? undefined : [workspace().root, name]);
    tab.cleanDoc = tab.state.doc;
    tab.cleanEol = tab.state.lineBreak;
    return tab;
  }

  async function newDraft() {
    const ticket = beginNavigation();
    const number = ++draftNumber;
    const name = "draft:" + number;
    const tab = await makeTab(name, t("Sans titre", "Untitled") + " " + number, "", undefined, true);
    tabs.set(name, tab);
    if (ticket === navigation) selectFile(name);
    else renderFileTabs();
  }

  async function loadFile(name) {
    if (!tabs.has(name)) {
      const file = await api("file" + query({ name }));
      const tab = await makeTab(name, basename(name), file.text, file.version, false, file.encoding);
      if (!tabs.has(name)) {
        tabs.set(name, tab);
        watchFiles();
      }
    }
    return tabs.get(name);
  }

  async function openFile(name, ticket = beginNavigation()) {
    if (workspace()?.platform === "windows" && /\.exe$/i.test(name)) {
      await openReference({ name }, ticket);
      return false;
    }
    if (imageFile(name)) {
      if (!tabs.has(name)) tabs.set(name, { name, title: basename(name), image: true });
    } else await loadFile(name);
    if (ticket !== navigation) {
      renderFileTabs();
      return false;
    }
    selectFile(name);
    return true;
  }

  async function openReference({ name, from, line, column, outside }, ticket) {
    if (workspace()?.platform === "windows" && /^\/(?!\/)/.test(name)) {
      status(t("Ce chemin Linux ne désigne pas un fichier local accessible depuis Windows."), true);
      return;
    }
    ticket ??= beginNavigation();
    try {
      const language = document.documentElement.lang;
      if (outside) {
        if (!workspace()?.trusted) throw Error(t("Ouvre un dossier de confiance pour ouvrir un fichier dans une autre application."));
        await api("shell/open-reference", { name, from, language });
        return;
      }
      const target = await api("file/open-reference", { name, from, line, column });
      if (!target || ticket !== navigation) return;
      if (target.external) {
        const { path, title, text } = target.external;
        editorModule ??= await import("./editor.js");
        const reader = await editorModule.readerSource(title, text);
        if (ticket !== navigation) return;
        const id = "external:" + path;
        tabs.set(id, { ...tabs.get(id), name: path, title, reader });
        selectFile(id);
        if (line && editor) editorModule.reveal(editor, line, column);
        return;
      }
      if (!target.executable) {
        await revealReference({ ...target, line, column }, ticket);
        return;
      }
      if (!workspace()?.trusted) throw Error(t("Ouvre un dossier de confiance pour accéder à ce programme."));
      const dialog = $("executable-actions");
      if (dialog.open) return;
      $("executable-action-name").textContent = target.fileName;
      $("executable-action-path").textContent = target.directory;
      const action = await modalChoice(dialog);
      if (ticket === navigation && (action === "reveal" || action === "launch")) {
        await api("shell/executable-reference", { name, from, expectedPath: target.path, action, language });
      }
    } catch (error) {
      if (ticket === navigation) report(error);
    }
  }

  async function revealReference({ name, line, column }, ticket = beginNavigation()) {
    const selected = await openFile(name, ticket);
    if (selected && name === activeFile && line && editor) editorModule.reveal(editor, line, column);
  }

  async function openDiff(name, layer, untracked) {
    const ticket = beginNavigation();
    const id = `diff:${layer}:${name}`;
    const diff = await api("diff" + query({ name, layer, ...(untracked ? { untracked: 1 } : {}) }));
    const notebookDiff = isNotebook(name) ? await api("notebook/diff", { name, layer }).catch(() => null) : null;
    if (ticket !== navigation) return;
    tabs.set(id, { name, layer, untracked, notebookDiff, title: `${basename(name)} · ${layer === "index" ? "index" : "diff"}`, diff });
    selectFile(id);
  }

  for (const id of ["diff", "markdown-preview", "git-review-summary"]) $(id).tabIndex = 0;

  bindContextMenu($("diff"), (event) => {
    const control = event.target.closest(".diff-line, .diff-hunk, .diff-word-toggle");
    if (!control || event.target.closest("input, textarea, a, .diff-comment")) return;
    const target = diffTargets.get(control);
    if (!target && !control.matches(".diff-word-toggle")) return;
    event.preventDefault();
    const selected = selectionText($("diff"));
    const actions = selected ? [copyMenuAction(t("Copier la sélection"), selected)] : [];
    if (target) {
      if (!selected) actions.push(copyMenuAction(t("Copier"), control.querySelector("code")?.textContent ||
        control.firstChild.textContent));
      const { name, line, oldLine, block } = target;
      if (name) {
        actions.push(
          [t("Ouvrir le fichier", "Open file"), () => revealReference({ name, line })],
          copyMenuAction(t("Copier la référence", "Copy reference"), name + (line || oldLine ? ":" + (line || oldLine) : "")),
        );
      }
      if (block?.comment) {
        actions.push(null, [t("Commenter le diff", "Comment on diff"), () => block.comment()]);
        if (workspace()?.trusted) actions.push([t("Expliquer avec l’IA", "Explain with AI"), () => {
          if (workspace()?.trusted) block.comment(true);
        }]);
      }
    } else {
      actions.push([control.textContent, () => control.click()]);
    }
    tabMenu.open(event.target, t("Actions du diff", "Diff actions"), actions, event);
  });

  bindContextMenu($("markdown-preview"), (event) => {
    if (event.target.closest("a, button, input, textarea")) return;
    const tab = tabs.get(activeFile);
    const block = event.target.closest("pre > code, p, li, td, th, h1, h2, h3, h4, h5, h6");
    const selected = selectionText($("markdown-preview"));
    if (!tab?.markdown || (!selected && !block && event.target !== event.currentTarget)) return;
    event.preventDefault();
    const actions = [];
    if (selected) actions.push(copyMenuAction(t("Copier la sélection"), selected));
    else if (block) actions.push(copyMenuAction(t(block.matches("pre > code") ? "Copier le bloc" : "Copier"), block.textContent));
    actions.push([t("Ouvrir le fichier source", "Open source file"), () => selectFile(tab.markdown)],
      copyMenuAction(t("Copier la référence", "Copy reference"), tab.name));
    tabMenu.open(event.target, t("Aperçu Markdown"), actions, event);
  });

  function renderDiff(diff) {
    tabMenu.dispose();
    const tab = tabs.get(activeFile);
    const fragment = document.createDocumentFragment();
    const revisions = tab?.revisions || [{ diff: diff || "Aucun changement à afficher." }];
    fragment.append(button(wordDiff ? t("Diff par ligne") : t("Diff par mot"), () => {
      wordDiff = !wordDiff;
      try { localStorage.setItem("vslight.diffWords", String(wordDiff)); } catch {}
      renderDiff(diff);
    }, "outline diff-word-toggle"));
    let remaining = 6000;
    for (const [revisionIndex, revision] of revisions.entries()) {
      if (remaining <= 0) break;
      const lines = revision.diff.split("\n", remaining + 1);
      if (tab?.revisions) {
        fragment.append(element("span", t("Tour", "Turn") + " " + (revision.number ?? revisionIndex + 1), "diff-file diff-turn"));
      }
      let oldLine;
      let newLine;
      let hunkIndex = 0;
      let path = tab?.layer || tab?.blockActions ? tab.name : undefined;
      let pendingBlock;
      function finishBlock() {
        if (!pendingBlock) return;
        const { row, index, patch, name } = pendingBlock;
        const content = patch.join("\n").slice(0, 12_000);
        const card = element("section", "", "diff-comment");
        const key = JSON.stringify([activeFile, revision.id, tab?.gitReview ? null : index, name, content]);
        const visibleControl = tab?.revisions || tab?.blockActions || tab?.gitReview;
        let toggle;
        if (visibleControl) {
          toggle = comments.card(key, name, content, card);
          row.append(toggle);
        } else card.hidden = true;
        pendingBlock.comment = (explain) => {
          toggle ??= comments.card(key, name, content, card);
          if (card.hidden || !explain) toggle.click();
          if (explain) card.querySelector(".diff-comment-actions button")?.click();
        };
        fragment.append(card);
        pendingBlock = undefined;
      }
      const visibleLines = lines.slice(0, remaining);
      const highlighted = wordDiff ? wordChanges(visibleLines) : new Map();
      for (const [lineIndex, line] of visibleLines.entries()) {
        if (line.startsWith("diff --git ")) {
          finishBlock();
          oldLine = newLine = undefined;
          const destination = line.lastIndexOf(" b/");
          const label = destination === -1 ? line.slice(11) : line.slice(destination + 3);
          path = tab?.layer || tab?.blockActions ? tab.name :
            [tab?.source?.repository, label].filter(Boolean).join("/");
          fragment.append(element("span", label, "diff-file"));
          continue;
        }
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (hunk) {
          finishBlock();
          oldLine = Number(hunk[1]);
          newLine = Number(hunk[2]);
          const row = element("span", line, "hunk diff-meta diff-hunk");
          const index = hunkIndex++;
          pendingBlock = { row, index, name: path, patch: [line] };
          diffTargets.set(row, { name: path, line: newLine || undefined, oldLine, block: pendingBlock });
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
        if (pendingBlock && pendingBlock.patch.length < 140) pendingBlock.patch.push(line.slice(0, 1600));
        const row = element("span", "", "diff-line " + change);
        if (change !== "added") row.dataset.old = oldLine++;
        if (change !== "removed") row.dataset.new = newLine++;
        diffTargets.set(row, { name: path, line: Number(row.dataset.new) || undefined,
          oldLine: Number(row.dataset.old) || undefined, block: pendingBlock });
        const code = element("code");
        if (highlighted.has(lineIndex)) highlightWords(code, line[0], highlighted.get(lineIndex));
        else code.textContent = line || " ";
        row.append(code);
        fragment.append(row);
      }
      finishBlock();
      remaining -= lines.length;
    }
    if (remaining < 0) fragment.append(element("span", "Aperçu limité à 6 000 lignes.", "diff-meta"));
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
      preview.replaceChildren(markdown(text, workspace()?.root, (reference) => openReference({ ...reference, from: tab.name })));
    } catch (error) {
      if (activeFile === id) preview.textContent = error.message;
    }
  }

  async function renderImage(tab) {
    const host = $("image-preview");
    const data = tab.data || (await api("image/preview", { name: tab.name })).data;
    if (tabs.get(activeFile) !== tab) return;
    const image = element("img");
    image.alt = tab.title;
    image.src = data;
    host.replaceChildren(image);
  }

  function selectFile(id, focus = true) {
    beginNavigation();
    showFile(id, focus);
  }

  function showFile(id, focus = true) {
    const old = tabs.get(activeFile);
    if (editor && old && id !== activeFile) old.scroll = editor.scrollDOM.scrollTop;
    activeFile = id;
    const tab = tabs.get(id);
    const notebook = Boolean(tab?.notebookDiff || tab?.state && isNotebook(tab.name));
    const notebookView = notebook && !tab.rawNotebook;
    const code = Boolean(tab?.state || tab?.reader) && !notebookView;
    if (editor) {
      lsp.attach();
      editor.destroy();
      editor = undefined;
    }
    $("editor-empty").hidden = Boolean(tab);
    $("line-wrap").hidden = !tab;
    $("code").hidden = !code;
    $("save").hidden = !tab?.state;
    $("git-blame").hidden = true;
    const explain = $("turn-explain");
    explain.hidden = !tab?.explain || !workspace()?.trusted;
    explain.onclick = tab?.explain ? () => tab.explain().catch(report) : null;
    $("image-preview").hidden = !tab?.image;
    $("image-preview").replaceChildren();
    $("diff").hidden = !tab || code || notebookView || Boolean(tab.markdown || tab.image);
    if (!tab?.gitReview) gitReview.render(null);
    $("notebook-toggle").hidden = !notebook;
    $("notebook-toggle").ariaLabel = $("notebook-toggle").title = notebookView
      ? (tab.notebookDiff ? t("Afficher le diff JSON", "Show JSON diff") : t("Afficher le JSON du notebook", "Show notebook JSON"))
      : t("Afficher les cellules du notebook", "Show notebook cells");
    notebooks?.clear();
    $("markdown-preview").hidden = !tab?.markdown;
    $("markdown-open").hidden = !tab?.state || !code || !isMarkdown(tab.name);
    $("breadcrumb").hidden = !tab;
    if (tab) {
      $("breadcrumb").textContent = tab.draft ? tab.title : tab.name;
      if (tab.reader) $("breadcrumb").textContent += " · " + t("Lecture seule");
      if (tab.image) {
        renderImage(tab).catch((error) => {
          if (tabs.get(activeFile) === tab) $("image-preview").textContent = error.message;
        });
      } else if (notebookView) {
        import("./notebook.js").then(({ notebookPanel }) => {
          if (tabs.get(activeFile) !== tab || tab.rawNotebook) return;
          notebooks ??= notebookPanel({ api, trusted: () => workspace()?.trusted, root: () => workspace()?.root,
            commit: commitNotebook, openReference });
          notebooks.view(tab);
        }).catch(report);
      } else if (tab.reader) {
        editor = editorModule.mountReader(tab.reader, $("code"), undefined, undefined, {
          label: t("Lecture seule"), moved: renderEditorStatus,
        });
        editorModule.setLineWrap(editor, wrap);
        if (tab.scroll) editor.scrollDOM.scrollTop = tab.scroll;
        if (focus) editor.focus();
      } else if (code) {
        editor = editorModule.mount(tab.state, $("code"), {
          searchProject,
          annotate: tab.draft ? undefined : (state, offset) => reviewPanel.annotate(tab.name, state, offset),
          codeAction: tab.draft ? undefined : (kind, context) => {
            if (workspace()?.trusted) quickAction(kind, context, id, tab.name);
            else status("Les actions IA nécessitent un dossier de confiance.", true);
          },
          semanticNavigation: languageFor(tab.name) ?
            (action, offset, text) => semanticNavigation(id, action, offset, text) : undefined,
          lsp: languageFor(tab.name) ? (action, offset, view) => lsp.query(tab.name, action, offset, view) : undefined,
          wrap,
        });
        tools.mounted(editor, editorModule);
        if (!tab.draft) {
          lsp.attach(tab.name, editor, editorModule);
          editorModule.markReview(editor, reviewPanel.forFile(tab.name));
        }
        gitMarks();
        if (tab.scroll) editor.scrollDOM.scrollTop = tab.scroll;
        if (focus) editor.focus();
      } else {
        if (tab.gitReview) gitReview.render(tab, (patch, focus) => {
          if (tabs.get(activeFile) !== tab) return;
          $("diff").hidden = patch === null;
          if (patch !== null) {
            renderDiff(patch);
            if (focus) ($("diff").querySelector(".diff-hunk") || $("diff")).scrollIntoView({ block: "start" });
          }
        });
        else if (tab.markdown) renderMarkdown(id, tab);
        else renderDiff(tab.diff);
      }
    }
    $("editor-body").scrollTop = 0;
    renderFileTabs();
    renderConflict();
    renderEditorStatus();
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

  async function closeFiles(ids) {
    const candidates = ids.map((id) => [id, tabs.get(id)]);
    if (candidates.some(([, tab]) => hasEdits(tab)) &&
        !await confirmAction(t("Fermer les onglets sélectionnés et abandonner les modifications non enregistrées ?"))) return;
    let watch = false;
    for (const [id, tab] of candidates) {
      if (!tab || tabs.get(id) !== tab) continue;
      if (tab.state && !tab.draft) {
        closedTabs.push({ name: id, pinned: tab.pinned, ...cursorOf(tab.state) });
        if (closedTabs.length > 20) closedTabs.shift();
        if (isNotebook(id)) notebooks?.close(id);
        lsp.close(id);
        watch = true;
      }
      tabs.delete(id);
      tabs.delete("markdown:" + id);
    }
    if (watch) watchFiles();
    if (!tabs.has(activeFile)) selectFile(tabOrder().at(-1)?.[0]);
    else renderFileTabs();
    layoutChanged();
  }

  async function reopenClosed() {
    const entry = closedTabs.pop();
    if (!entry) return;
    const ticket = beginNavigation();
    try {
      const tab = await loadFile(entry.name);
      if (ticket === navigation) {
        tab.pinned = entry.pinned;
        tab.state = tab.state.update({ selection: { anchor: positionAt(tab.state, entry) } }).state;
        selectFile(entry.name);
      } else renderFileTabs();
    } catch (error) {
      closedTabs.push(entry);
      report(error);
    }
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

  async function save(tab = tabs.get(activeFile), overwrite) {
    if (!tab) return false;
    if (tab.draft) return createEntry("file", tab).catch((error) => { report(error); return false; });
    while (tab.saving) await tab.saving;
    if (tabs.get(tab.name) !== tab || tab.conflict !== overwrite) return false;
    if (!tab.dirty && !overwrite) return true;
    const version = overwrite?.file?.version || tab.version;
    tab.diskRevision = (tab.diskRevision || 0) + 1;
    const document = tab.state.doc;
    const text = tab.state.sliceDoc();
    const eol = tab.state.lineBreak;
    const encoding = tab.encoding;
    tab.saving = (async () => {
      try {
        const result = await api("save", { name: tab.name, text, version, encoding });
        tab.version = result.version;
        tab.conflict = undefined;
        tab.cleanDoc = document;
        tab.cleanEol = eol;
        tab.cleanEncoding = encoding;
        tab.dirty = tab.encoding !== encoding || tab.state.lineBreak !== eol || !tab.state.doc.eq(document);
        renderFileTabs();
        renderConflict();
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
    canAnnotate: () => Boolean(editor && tabs.get(activeFile)?.state && !tabs.get(activeFile)?.draft),
    sendReview,
    mark() {
      if (editor && tabs.get(activeFile)?.state) editorModule.markReview(editor, reviewPanel.forFile(tabs.get(activeFile).name));
      splitView.mark();
    },
    async reveal(note) {
      if (!await openFile(note.name) || activeFile !== note.name) return;
      if (!editor && isNotebook(note.name)) { tabs.get(note.name).rawNotebook = true; selectFile(note.name); }
      if (editor) editorModule.reveal(editor, reviewLine(editor.state.doc, note), 1);
    },
    async saveReport(date, text) {
      const ticket = beginNavigation();
      const { name } = await api("review/export", { date, text });
      status(name + " créé");
      await openFile(name, ticket);
      await refreshFiles();
      await refreshGit();
    },
    report,
  });
  $("review-add").onclick = () => {
    if (editor && tabs.get(activeFile)?.state && !tabs.get(activeFile)?.draft) reviewPanel.annotate(tabs.get(activeFile).name, editor.state);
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
  return { tabs, get activeFile() { return activeFile; }, renderFileTabs, refreshFiles, openFile, openReference, revealReference, openDiff, renderDiff, openMarkdownPreview, isMarkdown, selectFile, save, reviewPanel, diskChanged, gitMarks,
    beginNavigation, reopenClosed,
    closeActive: () => closeFiles([activeFile]),
    closeAll: () => closeFiles([...tabs.keys()]),
    async saveAll() {
      for (const tab of tabs.values()) if (tab.state && tab.dirty && !await save(tab)) break;
    },
    cycleTab(direction) {
      const order = tabOrder();
      if (!order.length) return;
      const index = order.findIndex(([id]) => id === activeFile);
      selectFile(order[(index + direction + order.length) % order.length][0]);
    },
    setAllFolds(fold) { if (editor) editorModule.setAllFolds(editor, fold); },
    runEditorShortcut(id) { if (editor) editorModule.runEditorShortcut(editor, id); },
    previewClipboardImage(data) {
      const id = "clipboard:image";
      tabs.set(id, { name: id, title: t("Image du presse-papiers"), image: true, data });
      selectFile(id);
    },
    navigationIsCurrent(ticket) { return ticket === navigation; },
    openLocalDiff(id, title, diff, ticket) {
      if (ticket !== navigation) return;
      tabs.set(id, { name: title, title, diff });
      selectFile(id, false);
    },
    openGitReview(source, ticket) {
      if (ticket !== navigation) return;
      const id = "git:review:" + JSON.stringify([reviewScope(), source.repository || "", source.context, source.revision, source.digest]);
      if (!tabs.has(id)) {
        const entries = reviewFiles(source.diff);
        const { diff, ...metadata } = source;
        tabs.set(id, { name: source.context, title: source.context.split(" · ", 1)[0].slice(0, 36),
          gitReview: true, source: metadata, files: entries, selected: entries[0]?.index, mode: "guided", reviewScope: reviewScope() });
      }
      selectFile(id);
    },
    openCodexDiff(thread, revisions) {
      const id = "codex:diff:" + thread;
      tabs.set(id, { name: "Diff Codex", title: "Diff Codex · " + revisions.length, revisions });
      selectFile(id);
    },
    createEntry, newDraft,
    async setExplorerRoot(name) {
      if (explorerRoot === name) return;
      const before = explorerRoot;
      explorerRoot = createIn = name;
      try { await refreshFiles(); }
      catch (error) {
        if (explorerRoot === name) explorerRoot = createIn = before;
        throw error;
      }
    },
    get explorerRoot() { return explorerRoot; },
    notebookEvent(event) { notebooks?.event(event); },
    notebookStateChanged() { notebooks?.stateChanged(); },
    notebookRunning() { return notebooks?.running() || false; },
    notebookHasDraft(name) { return notebooks?.hasDraft(name) || false; },
    snapshotLayout() {
      const savedTabs = tabOrder().map(([, tab]) => tab)
        .filter((tab) => !tab.draft && (tab.state || (tab.image && !tab.data)))
        .slice(0, 100)
        .map((tab) => ({
          name: tab.name, pinned: Boolean(tab.pinned),
          ...(tab.state ? cursorOf(tab.state) : {}),
          rawNotebook: tab.rawNotebook === true,
          scroll: tab.name === activeFile && editor ? editor.scrollDOM.scrollTop : tab.scroll,
        }));
      return { tabs: savedTabs, active: savedTabs.some(({ name }) => name === activeFile) ? activeFile : tabs.get(activeFile)?.markdown,
        split: splitView.snapshotLayout() };
    },
    async restoreLayout(layout) {
      if (!Array.isArray(layout?.tabs)) return;
      const ticket = beginNavigation();
      for (const saved of layout.tabs.slice(0, 100)) {
        if (typeof saved?.name !== "string" || !saved.name || tabs.has(saved.name)) continue;
        try {
          if (imageFile(saved.name)) {
            tabs.set(saved.name, { name: saved.name, title: basename(saved.name), image: true, pinned: saved.pinned === true });
            continue;
          }
          const tab = await loadFile(saved.name);
          if (ticket !== navigation) {
            renderFileTabs();
            return;
          }
          tab.pinned = saved.pinned === true;
          if (isNotebook(saved.name)) tab.rawNotebook = saved.rawNotebook === true;
          const line = Number.isSafeInteger(saved.line) ? saved.line : 1;
          const column = Number.isSafeInteger(saved.column) ? saved.column : 1;
          tab.state = tab.state.update({ selection: { anchor: positionAt(tab.state, { line, column }) } }).state;
          if (saved.scroll > 0) tab.scroll = saved.scroll;
        } catch { /* The file can have moved since the last window. */ }
      }
      if (ticket !== navigation) return;
      showFile(tabs.has(layout.active) ? layout.active : [...tabs.keys()].at(-1), false);
      await splitView.restoreLayout(layout.split);
    },
    openReview(turn, name, diff, blockActions, ticket, explain) {
      const id = "turn:" + turn + ":" + name;
      if (ticket === undefined ? !tabs.has(id) : ticket !== navigation) return;
      tabs.set(id, { name, title: basename(name) + " · Revue", diff, blockActions, explain });
      if (ticket !== undefined) selectFile(id, false);
      else if (activeFile === id) showFile(id, false);
    },
    reveal(line, column) { if (editor) editorModule.reveal(editor, line, column); },
    apply(id, context, replacement) {
      const tab = tabs.get(id);
      if (!tab?.state?.doc.eq(context.doc)) return false;
      if (isNotebook(tab.name)) tab.rawNotebook = true;
      if (activeFile !== id || !editor) selectFile(id);
      const insert = editor.state.toText(replacement.replaceAll("\n", editor.state.lineBreak));
      editor.dispatch({ changes: { from: context.from, to: context.to, insert }, selection: { anchor: context.from + insert.length }, scrollIntoView: true, userEvent: "input" });
      editor.focus();
      return true;
    },
  };
}
