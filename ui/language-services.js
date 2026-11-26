import { $, report, status } from "./dom.js";
import { t } from "./i18n.js";

export function languageFor(name) {
  if (/\.pyi?$/i.test(name)) return "python";
  if (/\.rs$/i.test(name)) return "rust";
  if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)) return "typescript";
  if (/\.tf(?:vars)?$/i.test(name)) return "terraform";
  if (/\.ya?ml$/i.test(name)) return "yaml";
  if (/(^|\/)Dockerfile(?:\.[^/]+)?$|\.dockerfile$/i.test(name)) return "docker";
  return null;
}

export function languageServices({ api, trusted }) {
  const toggle = $("lsp-toggle");
  const running = new Set();
  const starting = new Set();
  const documents = new Map();
  const queues = new Map();
  let fresh;
  let timer;

  function render() {
    const language = fresh?.language;
    const use = running.has(language);
    toggle.hidden = !language;
    toggle.dataset.active = String(use);
    toggle.disabled = !trusted() || starting.has(language);
    toggle.setAttribute("aria-pressed", String(use));
    toggle.title = toggle.ariaLabel = use ? t("Arrêter le serveur LSP", "Stop language server") :
      t("Démarrer le serveur LSP", "Start language server");
  }

  function enqueue(language, task) {
    const ready = (queues.get(language) || Promise.resolve()).catch(() => {}).then(task);
    queues.set(language, ready);
    return ready;
  }

  function sync(record) {
    if (!record || !running.has(record.language)) return;
    const document = record.view.state.doc;
    return enqueue(record.language, async () => {
      if (!running.has(record.language) || documents.get(record.name) !== record || record.view?.state.doc !== document) return;
      if (record.sent === document) return record.version;
      record.sending = document;
      const { version } = await api("lsp/sync", { language: record.language, name: record.name, text: record.view.state.sliceDoc() });
      if (documents.get(record.name) !== record) return;
      record.sent = document;
      record.version = version;
      if (record.diagnostics?.version === version || record.diagnostics?.version == null) showDiagnostics(record);
      return version;
    });
  }

  function showDiagnostics(record) {
    if (record !== fresh || record.sending !== record.view?.state.doc || record.view?.destroyed) return;
    const { version, values } = record.diagnostics || {};
    if (values && (version == null || version === record.version)) record.module.applyLspDiagnostics(record.view, values);
  }

  function changed(name) {
    if (fresh?.name !== name || !running.has(fresh.language)) return;
    const record = fresh;
    clearTimeout(timer);
    timer = setTimeout(() => sync(record)?.catch(report), 250);
  }

  async function query(name, action, offset, view) {
    const record = documents.get(name);
    if (!record || record !== fresh || !running.has(record.language) || record.view !== view) return null;
    const doc = view.state.doc;
    const line = doc.lineAt(offset);
    const version = await sync(record);
    if (version == null || record !== fresh || view.state.doc !== doc) return null;
    const value = await api("lsp/query", { name, language: record.language, action, version,
      line: line.number - 1, character: offset - line.from });
    return record === fresh && view.state.doc === doc ? value : null;
  }

  toggle.onclick = async () => {
    const record = fresh;
    const language = record?.language;
    if (!language || !trusted() || starting.has(language)) return;
    starting.add(language);
    render();
    try {
      if (running.has(language)) {
        await api("lsp/stop", { language });
        clear(language);
      } else {
        await api("lsp/start", { language });
        if (!trusted()) return;
        running.add(language);
        if (fresh?.language === language) await sync(fresh);
        status(t("Serveur LSP actif.", "Language server running."));
      }
    } catch (error) { report(error); }
    finally { starting.delete(language); render(); }
  };

  function clear(language) {
    running.delete(language);
    for (const record of documents.values()) if (record.language === language) {
      record.sent = record.sending = record.diagnostics = undefined;
    }
    if (fresh?.language === language) fresh.module.applyLspDiagnostics(fresh.view, []);
    render();
  }

  document.addEventListener("vslight:languagechange", render);

  return {
    query, changed,
    navigate(name, action, offset) { return fresh ? query(name, action, offset, fresh.view) : null; },
    attach(name, view, module) {
      clearTimeout(timer);
      const language = name && languageFor(name);
      if (fresh?.view !== view) {
        if (fresh) fresh.view = null;
        fresh = undefined;
      }
      if (language && view) {
        const record = documents.get(name) || { name, language };
        record.view = view;
        record.module = module;
        documents.set(name, record);
        fresh = record;
        showDiagnostics(record);
        sync(record)?.catch(report);
      }
      render();
    },
    close(name) {
      const record = documents.get(name);
      documents.delete(name);
      if (record && running.has(record.language)) enqueue(record.language, () =>
        api("lsp/close-file", { language: record.language, name })).catch(() => {});
    },
    running: () => running.size > 0,
    stateChanged() {
      if (!trusted()) for (const language of [...running]) clear(language);
      render();
    },
    event(event) {
      if (event.type === "lsp-stopped") {
        if (event.error && running.has(event.language)) status(event.error, true);
        clear(event.language);
        return;
      }
      const record = documents.get(event.name);
      if (!record || record.language !== event.language || !running.has(event.language)) return;
      record.diagnostics = { version: event.version, values: event.diagnostics };
      showDiagnostics(record);
    },
  };
}
