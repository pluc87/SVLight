import { $, button, confirmAction, element, report, status } from "./dom.js";
import { t } from "./i18n.js";

const conflictCodes = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export function gitIntegration({ api, files, dirty, currentAgent, askAgent, perform }) {
  const trees = $("git-worktrees");
  const treeList = $("git-worktree-list");
  const conflicts = $("git-conflicts");
  let treeRevision = 0;
  let conflictRevision = 0;
  let selectedConflict;
  let available = false;

  async function refreshTrees() {
    if (trees.hidden) return;
    const revision = ++treeRevision;
    const entries = await api("git/worktree/list", {});
    if (trees.hidden || revision !== treeRevision) return;
    treeList.replaceChildren();
    for (const { branch, head: listedHead, merged } of entries) {
      const row = element("div", "", "history-row");
      const label = branch.replace("refs/heads/", "");
      const merge = button(t("Fusionner"), async () => {
        const { head, base, target, truncated } = preview;
        if (!await confirmAction(t("Fusionner le commit relu dans cette branche ?") + "\n\n" +
          target.replace("refs/heads/", "") + " ← " + head.slice(0, 12) +
          (truncated ? "\n" + t("L’aperçu du diff est tronqué.") : ""))) return;
        if (await perform("git/worktree/merge", { branch, head, base, target, confirmed: true })) await refreshTrees();
      }, "outline");
      let preview;
      merge.disabled = true;
      row.append(element("span", merged ? label + " · " + t("Fusionné") : label),
        button(t("Ouvrir le worktree"), () => api("git/worktree/open", { branch }), "outline"),
        button(t("Relire le worktree"), async () => {
          merge.disabled = true;
          const ticket = files.beginNavigation();
          preview = await api("git/worktree/review", { branch });
          const patch = preview.patch || t("Aucune différence de contenu.");
          if (!files.navigationIsCurrent(ticket)) return;
          files.openLocalDiff("worktree:" + branch, label, patch, ticket);
          if (preview.truncated) status(t("L’aperçu du diff est tronqué."), true);
          merge.disabled = false;
        }, "outline"), merge,
        button(t("Supprimer le worktree"), async () => {
          const question = merged ? t("Supprimer le worktree et sa branche fusionnée ?")
            : t("Supprimer le worktree et abandonner ses commits non fusionnés ?");
          if (!await confirmAction(question + "\n\n" + label)) return;
          if (await perform("git/worktree/remove", {
            branch, head: listedHead, confirmed: true, discardUnmerged: !merged,
          })) await refreshTrees();
        }, "outline"));
      treeList.append(row);
    }
  }

  $("git-worktrees-toggle").onclick = () => {
    trees.hidden = !trees.hidden;
    $("git-worktrees-toggle").setAttribute("aria-expanded", String(!trees.hidden));
    refreshTrees().catch(report);
  };
  $("git-worktree-launch").onclick = async () => {
    const control = $("git-worktree-launch");
    if (!available || control.disabled) return;
    control.disabled = true;
    try {
      await api("git/worktree/create", { agent: currentAgent() });
      await refreshTrees();
    } catch (error) { report(error); }
    finally { control.disabled = false; }
  };

  async function renderConflicts(changes, mergeInProgress) {
    const revision = ++conflictRevision;
    const hint = changes.some(({ index, work }) => conflictCodes.has(index + work));
    const knownConflicts = hint ? await api("git/conflicts", {}) : [];
    if (revision !== conflictRevision) return;
    conflicts.replaceChildren();
    conflicts.hidden = !knownConflicts.length && !mergeInProgress;
    if (conflicts.hidden) {
      selectedConflict = undefined;
      return;
    }
    conflicts.append(element("h4", t("Conflits de fusion")));
    if (mergeInProgress && !knownConflicts.length) {
      conflicts.append(button(t("Terminer la fusion"), () => perform("git/merge/finish", {}), "outline"));
    }
    for (const name of knownConflicts) {
      conflicts.append(button(name, () => {
        selectedConflict = name;
        return renderConflicts(changes, mergeInProgress);
      }, "change-main"));
    }
    if (!knownConflicts.includes(selectedConflict)) return;
    const name = selectedConflict;
    conflicts.append(button(t("Demander à l’agent de résoudre"), () => askAgent(
      t("Résous le conflit Git dans ce fichier. Préserve les changements utiles des deux côtés. Laisse la fusion ouverte pour ma relecture.") +
      "\n\n" + JSON.stringify({ file: name })), "outline"));
    const detail = element("div");
    conflicts.append(detail);
    let result;
    try { result = await api("git/conflict", { name }); }
    catch (error) {
      if (revision === conflictRevision) detail.append(element("p", t(error.message)),
        button(t("Ouvrir dans l’éditeur"), () => files.openFile(name), "outline"));
      return;
    }
    if (revision !== conflictRevision) return;
    function choose(choice, index) {
      return async () => {
        if (dirty()) throw Error(t("Enregistre d’abord tes fichiers ouverts."));
        await perform("git/conflict/resolve", { name, choice, index, version: result.version });
      };
    }
    if (!result.blocks.length) {
      detail.append(button(t("Indexer la résolution"), choose("stage"), "outline"));
      return;
    }
    for (const { index, ours, theirs } of result.blocks) {
      const row = element("div", "", "git-conflict-block");
      row.append(
        element("div", t("Ma version"), "group-label"), element("pre", ours),
        element("div", t("Leur version"), "group-label"), element("pre", theirs),
        button(t("Garder la mienne"), choose("ours", index), "outline"),
        button(t("Garder la leur"), choose("theirs", index), "outline"),
        button(t("Garder les deux"), choose("both", index), "outline"),
      );
      detail.append(row);
    }
  }

  return {
    refresh(info) {
      available = Boolean(info?.enabled);
      if (!available) {
        treeRevision++;
        conflictRevision++;
        trees.hidden = conflicts.hidden = true;
        $("git-worktrees-toggle").setAttribute("aria-expanded", "false");
        return;
      }
      renderConflicts(info.changes, info.mergeInProgress).catch(report);
    },
  };
}
