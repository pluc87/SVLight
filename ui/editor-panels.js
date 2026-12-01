import { $, button, confirmAction, element, query, report, status } from "./dom.js";
import { t } from "./i18n.js";
import { projectTasks } from "./project-tasks.js";
import { validProjectPattern } from "./project-navigation.js";

function versionDiff(name, previous, current) {
  const before = current.split(/\r?\n/);
  const after = previous.split(/\r?\n/);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let endBefore = before.length, endAfter = after.length;
  while (endBefore > prefix && endAfter > prefix && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--; endAfter--;
  }
  if (prefix === endBefore && prefix === endAfter) return "";
  const quote = name.replace(/[\r\n]/g, "�");
  return [`diff --git a/${quote} b/${quote}`,
    `@@ -${prefix + 1},${endBefore - prefix} +${prefix + 1},${endAfter - prefix} @@`,
    ...before.slice(prefix, Math.min(endBefore, prefix + 3000)).map((line) => "-" + line),
    ...after.slice(prefix, Math.min(endAfter, prefix + 3000)).map((line) => "+" + line),
  ].join("\n");
}

export function editorPanels({ api, workspace, files, lsp, selectSidebar, refreshGit, askAgent, sessionScope }) {
  const problems = $("problem-list");
  projectTasks({ api, workspace, askAgent, scope: sessionScope });
  const history = $("file-history");
  const replaces = $("project-replace-results");
  let historyRevision = 0;
  let replaceRevision = 0;
  let applying = false;
  let analysisName;
  const dirty = (name) => files.tabs.get(name)?.dirty || files.notebookHasDraft(name);

  function renderProblems() {
    if ($("problems").hidden) return;
    $("tasks-open").disabled = !workspace()?.trusted;
    const fragment = document.createDocumentFragment();
    let remaining = 500;
    for (const { name, values } of lsp.allDiagnostics()) {
      if (!remaining) {
        fragment.append(element("p", t("Aperçu limité à 500 diagnostics.")));
        break;
      }
      fragment.append(element("div", name, "group-label"));
      for (const value of values.slice(0, remaining)) {
        remaining--;
        const line = (value.range?.start?.line ?? 0) + 1;
        const column = (value.range?.start?.character ?? 0) + 1;
        const row = button(`${line}:${column} · ${value.message}`, () => files.revealReference({ name, line, column }), "search-hit");
        row.dataset.severity = String(value.severity ?? 1);
        const hit = element("div", "", "history-row");
        hit.append(row);
        if (workspace()?.trusted) hit.append(button(t("Corriger avec l’agent"), () => askAgent(
          t("Corrige le problème signalé par ce diagnostic. Vérifie le code avant de modifier le fichier.") +
          "\n\n" + JSON.stringify({ name, line, column, source: value.source, diagnostic: String(value.message).slice(0, 2000) })), "outline"));
        fragment.append(hit);
      }
    }
    if (!fragment.children.length) fragment.append(element("p", t("Aucun diagnostic LSP sur les fichiers ouverts.")));
    problems.replaceChildren(fragment);
  }

  async function showHistory(name) {
    analysisName = name;
    const revision = ++historyRevision;
    selectSidebar("file-history");
    history.replaceChildren(element("div", name, "group-label"));
    try {
      const entries = await api("history/list", { name });
      if (revision !== historyRevision) return;
      if (!entries.length) history.append(element("p", t("Aucune version locale enregistrée.")));
      for (const { id, timestamp, bytes } of entries) {
        const row = element("div", "", "history-row");
        const label = new Date(timestamp).toLocaleString() + " · " + bytes + " o";
        row.append(button(label, async () => {
          const ticket = files.beginNavigation();
          const [snapshot, disk] = await Promise.all([api("history/read", { name, id }), api("file" + query({ name }))]);
          const text = files.tabs.get(name)?.state?.sliceDoc() ?? disk.text;
          files.openLocalDiff(`history:${name}:${id}`, t("Historique local") + " · " + name, versionDiff(name, snapshot.text, text), ticket);
        }));
        const restore = button(t("Restaurer cette version"), async () => {
          if (dirty(name)) throw Error(t("Enregistre les modifications locales du fichier avant de le restaurer."));
          const current = await api("file" + query({ name }));
          if (!await confirmAction(t("Restaurer cette version du fichier ?")) || dirty(name)) return;
          await api("history/restore", { name, id, version: current.version });
          files.diskChanged([name]);
          await refreshGit();
          if (analysisName === name && !history.hidden) await showHistory(name);
        }, "outline");
        restore.disabled = !workspace()?.trusted;
        row.append(restore);
        history.append(row);
      }
    } catch (error) { report(error); }
  }

  function invalidate() {
    if (!applying) { replaceRevision++; replaces.replaceChildren(); }
  }
  for (const id of ["project-search-input", "project-search-case", "project-search-regex", "project-replace-input"]) $(id).addEventListener("input", invalidate);
  $("project-replace-form").onsubmit = async (event) => {
    event.preventDefault();
    const text = $("project-search-input").value;
    if (!text || applying || !workspace()) return;
    const payload = { text, replace: $("project-replace-input").value, caseSensitive: $("project-search-case").checked, regex: $("project-search-regex").checked };
    const revision = ++replaceRevision;
    if (payload.regex && !validProjectPattern(text)) {
      replaces.textContent = t("Expression régulière invalide.");
      return;
    }
    replaces.textContent = t("Chargement…");
    try {
      const preview = await api("replace/preview", payload);
      if (revision !== replaceRevision) return;
      replaces.replaceChildren();
      if (preview.truncated) replaces.append(element("p", t("L’aperçu a atteint les limites de recherche.")));
      if (!preview.files.length) {
        replaces.append(element("p", t("Aucun fichier à modifier.")));
        return;
      }
      const included = new Set(preview.files.map(({ name }) => name));
      const apply = button(t("Appliquer le remplacement"), async () => {
        if (applying || revision !== replaceRevision || !included.size) return;
        if (!await confirmAction(t("Appliquer les remplacements dans les fichiers sélectionnés ?")) || revision !== replaceRevision) return;
        applying = apply.disabled = true;
        try {
          const eligible = preview.files.filter(({ name }) => included.has(name));
          const skipped = eligible.filter(({ name }) => dirty(name));
          const results = await api("replace/apply", { ...payload, files: eligible.filter(({ name }) => !dirty(name)) });
          replaces.replaceChildren(...[...results, ...skipped.map(({ name }) => ({ name, error: t("Ce fichier a des modifications non enregistrées.") }))]
            .map(({ name, count, error }) => element("p", name + " · " + (error ?? count))));
          files.diskChanged(results.filter((row) => row.count).map(({ name }) => name));
          await refreshGit();
        } finally { applying = false; apply.disabled = false; }
      }, "primary");
      for (const entry of preview.files) {
        const row = element("label", "", "history-row");
        const checkbox = element("input");
        checkbox.type = "checkbox";
        checkbox.checked = true;
        checkbox.onchange = () => {
          if (checkbox.checked) included.add(entry.name); else included.delete(entry.name);
          apply.disabled = !included.size || applying;
        };
        row.append(checkbox, element("strong", `${entry.name} · ${entry.count}`),
          element("small", entry.before + " → " + entry.after));
        replaces.append(row);
      }
      replaces.append(apply);
    } catch (error) {
      if (revision === replaceRevision) replaces.textContent = error.message;
    }
  };
  document.addEventListener("vslight:languagechange", renderProblems);
  return { renderProblems, showHistory, showProblems() { selectSidebar("problems"); renderProblems(); } };
}
