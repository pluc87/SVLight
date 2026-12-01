import { $, button, element, query, status, report } from "./dom.js";
import { t } from "./i18n.js";

export function validProjectPattern(source) {
  try { new RegExp(source, "u"); return true; } catch { return false; }
}

export function projectNavigation({ api, files, openReference, showSearch, workspace, lsp }) {
  let semanticWorker;
  let semanticIdle;
  let semanticBusy = false;
  let semanticId = 0;

  function analyzeSymbol(payload) {
    const worker = semanticWorker ||= new Worker("/semantic-worker.js", { type: "module" });
    const id = ++semanticId;
    return new Promise((resolve, reject) => {
      function finish(error, value) {
        clearTimeout(timer);
        worker.removeEventListener("message", message);
        worker.removeEventListener("error", failed);
        if (error) reject(error);
        else resolve(value);
      }
      function message({ data }) {
        if (data.id !== id) return;
        finish(data.error ? new Error(data.error) : null, data.locations);
      }
      function failed(event) {
        finish(new Error(event.message || "Le moteur de navigation n’a pas démarré."));
      }
      const timer = setTimeout(() => finish(new Error("La recherche du symbole a dépassé le délai.")), 60_000);
      worker.addEventListener("message", message);
      worker.addEventListener("error", failed);
      worker.postMessage({ ...payload, id });
    });
  }

  async function semanticNavigation(name, action, offset, text) {
    if (semanticBusy || !workspace()) return;
    semanticBusy = true;
    const ticket = files().beginNavigation();
    clearTimeout(semanticIdle);
    status("Recherche du symbole…");
    try {
      let locations = await lsp.navigate(name, action, offset);
      let truncated = false;
      if (!locations) {
        if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)) {
          status("Démarre le serveur LSP dans la barre d’état.");
          return;
        }
        const snapshot = await api("semantic-project", { name });
        truncated = snapshot.truncated;
        const projectFiles = new Map(snapshot.files.map((file) => [file.name, file]));
        for (const [id, tab] of files().tabs) {
          if (tab.state && /\.[cm]?[jt]sx?$/i.test(id)) projectFiles.set(id, { name: id, text: tab.state.doc.toString() });
        }
        projectFiles.set(name, { name, text });
        locations = await analyzeSymbol({ name, action, offset, files: Array.from(projectFiles.values()) });
      }
      if (!files().navigationIsCurrent(ticket) || files().activeFile !== name) return;
      if (!locations.length) {
        status(truncated ? "Aucun résultat dans les fichiers analysés. Le dossier dépasse la limite d’analyse." : "Aucun résultat pour ce symbole dans le dossier.");
        return;
      }
      status(truncated ? "Résultats partiels. Le dossier dépasse la limite d’analyse." : "");
      if (locations.length === 1 && action !== "references") {
        await openReference(locations[0], ticket);
        return;
      }
      const labels = { definition: "Définitions", typeDefinition: "Définitions du type", implementation: "Implémentations", references: "Références" };
      $("symbol-title").textContent = `${labels[action]} · ${locations.length}`;
      $("symbol-locations").replaceChildren(...locations.map((location) => {
        const row = button("", () => {
          $("symbol-results").close();
          openReference(location);
        }, "history-row");
        row.append(element("strong", `${location.name}:${location.line}`), element("small", location.preview));
        return row;
      }));
      if (!$("symbol-results").open) $("symbol-results").showModal();
    } catch (error) {
      semanticWorker?.terminate();
      semanticWorker = undefined;
      report(error);
    } finally {
      semanticBusy = false;
      semanticIdle = setTimeout(() => {
        semanticWorker?.terminate();
        semanticWorker = undefined;
      }, 45_000);
    }
  }

  let searchRevision = 0;

  function searchProject(text = "") {
    showSearch();
    const input = $("project-search-input");
    const query = text.split(/\r?\n/, 1)[0].slice(0, 500);
    if (query) {
      input.value = query;
      $("project-search-form").requestSubmit();
    }
    input.focus();
    input.select();
  }

  $("project-search-form").onsubmit = async (event) => {
    event.preventDefault();
    const results = $("project-search-results");
    if (!workspace()) {
      results.replaceChildren(element("p", "Choisis un dossier de travail.", "group-label"));
      return;
    }
    const text = $("project-search-input").value;
    const caseSensitive = $("project-search-case").checked;
    const regex = $("project-search-regex").checked;
    const revision = ++searchRevision;
    if (regex && !validProjectPattern(text)) {
      results.textContent = t("Expression régulière invalide.");
      return;
    }
    results.replaceChildren(element("p", "Recherche…", "group-label"));
    try {
      const page = await api("search", { text, caseSensitive, regex });
      if (revision !== searchRevision) return;
      const exact = page.hits.length === 1 ? "1 résultat" : `${page.hits.length} résultats`;
      results.replaceChildren(element("div", page.truncated ? "200 premiers résultats" : exact, "group-label"));
      for (const hit of page.hits) {
        const title = `${hit.name}:${hit.line}`;
        const row = button("", () => openReference(hit), "search-hit", title);
        row.append(element("span", title), element("small", hit.preview));
        results.append(row);
      }
    } catch (error) {
      if (revision === searchRevision) results.replaceChildren(element("p", error.message, "group-label"));
    }
  };
  return { searchProject, semanticNavigation };
}
