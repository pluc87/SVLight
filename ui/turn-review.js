import { $, button, confirmAction, element, report, status } from "./dom.js";
import { t } from "./i18n.js";

export async function collectTurnContext(record, readDiff, full = false) {
  const sample = full ? record.files : record.files.slice(0, 8);
  const names = record.files.slice(0, full ? 80 : 48).map(({ name }) => name.slice(0, 160));
  const patches = [];
  const incomplete = [];
  let remaining = full ? 38_000 : 11_200;
  for (const { name } of sample) {
    if (!remaining) { incomplete.push(name); continue; }
    const { patch } = await readDiff(name);
    if (!patch?.startsWith("diff --git")) { incomplete.push(name); continue; }
    const excerpt = patch.slice(0, full ? remaining : Math.min(1400, remaining));
    patches.push(excerpt);
    remaining -= excerpt.length;
    if (excerpt.length < patch.length) incomplete.push(name);
  }
  const history = record.history;
  const truncated = Boolean(record.skipped || incomplete.length || sample.length < record.files.length ||
    names.length < record.files.length || record.files.some(({ name }) => name.length > 160) ||
    history?.added?.length > 640 || history?.removed?.length > 640);
  const context = JSON.stringify({ total: record.files.length, names, skipped: record.skipped, overlap: record.overlap,
    editorWrite: record.editorWrite, sampled: sample.length, textPatches: patches.length, truncated,
    incomplete: incomplete.map((name) => name.slice(0, 160)),
    history: history && { before: history.before, after: history.after, rewritten: history.rewritten,
      added: history.added?.slice(0, 640), removed: history.removed?.slice(0, 640) },
  });
  return { text: [context, ...patches].join("\n\n"), truncated };
}

export function turnReview({ api, enabled, files, gitChanged, names, dirty, explainDiff }) {
  const records = new Map();
  const select = $("turn-reviews");
  const section = $("turn-review");
  const summarize = $("turn-review-ai");
  let selected;

  async function start(agent) {
    if (!enabled()) return;
    const id = Date.now() + "-" + crypto.randomUUID();
    try {
      await api("review-turn/start", { id });
      return { agent, id };
    } catch (error) { report(error); }
  }

  async function finish(ticket, thread) {
    if (!ticket || !enabled()) return;
    try {
      const result = await api("review-turn/finish", { id: ticket.id });
      if (!result?.files.length && !result?.skipped && !result?.history) return;
      records.set(ticket.id, { ...result, ...ticket, at: new Date(), thread });
      if (records.size > 4) records.delete(records.keys().next().value);
      selected = ticket.id;
      $("turn-review-toggle").hidden = false;
      const count = result.files.length;
      $("turn-review-toggle").textContent = t("Revue", "Review") + " (" + count + ")";
      if (!$("git").hidden) section.hidden = false;
      status(t("Revue du tour disponible dans Git.", "Turn review available in Git."));
      render();
    } catch (error) { report(error); }
  }

  function render() {
    if (section.hidden) return;
    select.replaceChildren(...[...records.values()].reverse().map((record) =>
      new Option(t("Pendant le tour de") + " " + names[record.agent] + " · " + record.at.toLocaleTimeString(), record.id)));
    select.value = selected;
    const record = records.get(selected);
    if (!record) return;
    summarize.disabled = record.preparingSummary || (!record.files.length && !record.history);
    const rows = $("turn-review-files");
    rows.replaceChildren();
    for (const file of record.files) {
      const row = element("div", "", "change turn-change");
      const diff = button(file.name, () => open(record, file.name).catch(report), "change-main", file.name);
      row.append(diff, button(t("Expliquer ce diff"), () => explain(record, file.name), "outline"));
      if (file.state === null) {
        row.append(decideButton(record, file.name, undefined, true), decideButton(record, file.name, undefined, false));
      } else {
        row.append(element("span", file.state ? t("Gardé", "Kept") : t("Annulé", "Reverted"), "linked-meta"));
      }
      rows.append(row);
    }
    $("turn-review-skipped").textContent = record.skipped ? record.skipped + " " +
      t("fichier(s) hors des limites de capture", "file(s) outside capture limits") : "";
    const warnings = [t("Source inconnue. La comparaison couvre tout le dossier pendant ce tour.")];
    if (record.overlap) warnings.push(t("D’autres tours étaient actifs. Le diff peut inclure leurs changements.",
      "Other turns overlapped. The diff may include their changes."));
    if (record.editorWrite) warnings.push(t("Des fichiers ont été enregistrés depuis l’éditeur pendant ce tour.",
      "Files were saved from the editor during this turn."));
    $("turn-review-warning").textContent = warnings.join(" ");
    renderHistory(record);
  }

  function renderHistory(record) {
    const panel = $("turn-review-history");
    panel.replaceChildren();
    panel.hidden = !record.history;
    if (panel.hidden) return;
    const { before, after, removed, added, rewritten, restorable } = record.history;
    if (rewritten) panel.append(element("strong", t("Historique réécrit")));
    for (const [label, hash, commits] of [[t("Avant le tour"), before, removed], [t("Après le tour"), after, added]]) {
      panel.append(element("p", label + " · " + hash.slice(0, 12)));
      if (commits) panel.append(element("pre", commits.trim()));
    }
    if (restorable) panel.append(button(t("Revenir à l’état d’avant le tour"), async () => {
      if (dirty()) throw Error(t("Enregistre d’abord tes fichiers ouverts."));
      if (!await confirmAction(t("Ramener la branche au commit d’avant le tour ? L’arbre de travail doit être propre.") +
        "\n\n" + after.slice(0, 12) + " → " + before.slice(0, 12)) || dirty()) return;
      await api("review-turn/restore-head", { id: record.id, confirmed: true });
      record.history.restorable = false;
      files.diskChanged(files.tabs.keys());
      await files.refreshFiles();
      await gitChanged();
      render();
    }, "outline"));
  }

  async function decide(record, name, block, accept) {
    if (!accept && (files.tabs.get(name)?.dirty || files.notebookHasDraft(name))) throw Error(t("Enregistre ou ferme le brouillon ouvert avant d’annuler.",
      "Save or close the open draft before reverting."));
    if (!accept && !await confirmAction(t("L’auteur de ce changement est inconnu. Confirmer son annulation ?"))) return null;
    const info = await api("review-turn/decide", { id: record.id, name, block, accept, confirmUnattributed: !accept });
    const index = record.files.findIndex((file) => file.name === name);
    record.files[index] = info;
    render();
    if (!accept) {
      files.diskChanged([name]);
      await gitChanged();
    }
    return info;
  }

  function decideButton(record, name, block, accept, updated) {
    const title = accept ? t("Accepter", "Accept") : t("Annuler", "Revert");
    const control = button(title, async () => {
      control.disabled = true;
      try { const result = await decide(record, name, block, accept); if (result) updated?.(result); }
      catch (error) { report(error); }
      finally { control.disabled = false; }
    }, "outline");
    return control;
  }

  async function explain(record, name, detail) {
    detail ??= await api("review-turn/diff", { id: record.id, name });
    if (!detail.patch?.startsWith("diff --git")) {
      status(t("Ce fichier n’a pas de diff textuel à expliquer."), true);
      return;
    }
    explainDiff(name, { text: detail.patch, truncated: false });
  }

  summarize.onclick = async () => {
    const record = records.get(selected);
    if (!record || record.preparingSummary || !enabled()) return;
    record.preparingSummary = summarize.disabled = true;
    try {
      const read = (name) => api("review-turn/diff", { id: record.id, name });
      const context = await collectTurnContext(record, read);
      if (selected !== record.id || !enabled()) return;
      let full;
      explainDiff(t("Synthèse du tour"), context, true, () => full ??= collectTurnContext(record, read, true).catch((error) => {
        full = undefined;
        throw error;
      }));
    } catch (error) { report(error); }
    finally {
      record.preparingSummary = false;
      if (selected === record.id) summarize.disabled = false;
    }
  };

  async function open(record, name) {
    const ticket = files.beginNavigation();
    let detail = await api("review-turn/diff", { id: record.id, name });
    const hunks = (detail.patch || "").split(/(?=^@@ )/m).slice(1);
    function renderDiff(navigationTicket) {
      files.openReview(record.id, name, detail.patch || t("Changement binaire ou sans contenu textuel.", "Binary or non-textual change."),
        (index, start, end) => {
          const actions = [];
          if (detail.partial && detail.blocks[index] === null) {
            const update = (result) => { detail = result; renderDiff(); };
            actions.push(decideButton(record, name, index, true, update), decideButton(record, name, index, false, update));
          }
          if (detail.blocks[index] !== null && detail.blocks[index] !== undefined) actions.push(element("small",
            detail.blocks[index] ? t(" Gardé", " Kept") : t(" Annulé", " Reverted")));
          actions.push(button(t("Ajouter une note", "Add a note"), () => files.reviewPanel.annotatePatch({
            name, first: start, last: end, anchor: "", context: (hunks[index] || "").slice(0, 4000),
            thread: record.thread ? { agent: record.agent, id: record.thread } : undefined,
          }), "outline"));
          return actions;
        }, navigationTicket, () => explain(record, name, detail));
    }
    renderDiff(ticket);
  }

  $("turn-review-toggle").onclick = () => { section.hidden = !section.hidden; render(); };
  select.onchange = () => { selected = select.value; render(); };
  document.addEventListener("vslight:languagechange", () => {
    const record = records.get(selected);
    if (record) $("turn-review-toggle").textContent = t("Revue", "Review") + " (" + record.files.length + ")";
    render();
  });
  return { start, finish };
}
