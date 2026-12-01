import { $ } from "./dom.js";
import { t } from "./i18n.js";

export function newNotebookCell(type) {
  const cell = { id: crypto.randomUUID(), cell_type: type, metadata: {}, source: [] };
  if (type === "code") Object.assign(cell, { execution_count: null, outputs: [] });
  return cell;
}

function notebookTemplate() {
  return JSON.stringify({
    cells: [newNotebookCell("code")],
    metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  }, null, 1) + "\n";
}

export function fileCreation(api) {
  const dialog = $("entry-dialog");
  const field = $("entry-name");
  const form = $("entry-form");
  const submit = $("entry-submit");
  const cancel = $("entry-cancel");
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (event) => { if (submit.disabled) event.preventDefault(); };

  return function create(kind, directory, draft, operation) {
    if (document.querySelector("dialog[open]")) return Promise.resolve(null);
    const title = kind === "directory" ? t("Nouveau dossier", "New folder") :
      kind === "notebook" ? t("Nouveau notebook", "New notebook") :
        draft ? t("Enregistrer sous", "Save as") : t("Nouveau fichier", "New file");
    $("entry-title").textContent = operation?.title || title;
    submit.textContent = draft ? t("Enregistrer", "Save") : t("Créer", "Create");
    $("entry-error").textContent = "";
    const prefix = directory ? directory + "/" : "";
    field.value = operation?.name ?? (prefix + (kind === "notebook" ? "Untitled.ipynb" : ""));
    let result = null;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      let name = field.value.trim();
      if (kind === "notebook" && name && !/\.ipynb$/i.test(name)) name += ".ipynb";
      if (!name || name.endsWith("/")) {
        $("entry-error").textContent = t("Saisis un nom.", "Enter a name.");
        return;
      }
      field.disabled = submit.disabled = cancel.disabled = true;
      try {
        let text = draft?.state.sliceDoc() ?? "";
        if (!text && kind !== "directory" && /\.ipynb$/i.test(name)) text = notebookTemplate();
        result = operation ? await operation.run(name) : await api("files/create", { name, kind: kind === "directory" ? kind : "file", text });
        dialog.close();
      } catch (error) {
        $("entry-error").textContent = error.message;
      } finally {
        field.disabled = submit.disabled = cancel.disabled = false;
        if (dialog.open) field.focus();
      }
    };
    dialog.showModal();
    field.focus();
    field.setSelectionRange(prefix.length, /.ipynb$/i.test(field.value) ? field.value.length - 6 : field.value.length);
    return new Promise((resolve) => dialog.addEventListener("close", () => resolve(result), { once: true }));
  };
}
