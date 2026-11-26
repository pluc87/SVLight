import { $, element, button, status, report } from "./dom.js";
import { t } from "./i18n.js";

export function gitPanel({ api, workspace, files, dirty }) {
  let gitRevision = 0;
  let changing = false;
  let generating = false;
  async function refreshGit() {
    if (!workspace()?.trusted) {
      $("git-count").textContent = "";
      $("branch").textContent = "";
      $("commit-form").hidden = true;
      $("git-toolbar").hidden = true;
      $("changes").replaceChildren(element("p", "Git est désactivé en mode restreint.", "group-label"));
      return;
    }
    const revision = ++gitRevision;
    const info = await api("git");
    if (revision !== gitRevision) return;
    $("git-count").textContent = info.changes.length || "";
    $("branch").textContent = info.enabled ? `⑂ ${info.branch}` : "Git";
    $("commit-form").hidden = !info.enabled;
    $("git-toolbar").hidden = !info.enabled;
    $("commit").disabled = !info.changes.some(({ index }) => index !== " " && index !== "?" && index !== "U");
    $("commit-ai").disabled = $("commit").disabled || generating;
    if (info.enabled) {
      const branches = await api("git/branches");
      if (revision !== gitRevision) return;
      const branch = info.branch.replace(/^No commits yet on /, "").split("...", 1)[0];
      $("git-branch").replaceChildren(...branches.map((name) => new Option(name, name)));
      if (!branches.includes(branch)) $("git-branch").prepend(new Option(branch, branch));
      $("git-branch").value = branch;
    }
    const changes = $("changes");
    changes.replaceChildren();
    const staged = info.changes.filter(({ index }) => index !== " " && index !== "?");
    const local = info.changes.filter(({ work }) => work !== " ");
    if (!info.enabled || !info.changes.length) {
      changes.append(element("p", info.enabled ? "Aucun changement" : "Ce dossier ne contient pas de dépôt Git.", "group-label"));
    }
    for (const [label, layer, list] of [["Indexés", "index", staged], ["Modifications", "work", local]]) {
      if (!list.length) continue;
      changes.append(element("div", label, "group-label"));
      for (const { name, index, work } of list) {
        const row = element("div", "", "change");
        const diff = button("", () => files.openDiff(name, layer, index === "?").catch(report), "change-main", name);
        diff.append(element("span", layer === "index" ? index : work, "change-code"), element("span", name));
        const action = button(layer === "index" ? "−" : "+", async () => {
          action.disabled = true;
          try {
            await api(layer === "index" ? "unstage" : "stage", { name });
            await refreshGit();
          } catch (error) {
            report(error);
            action.disabled = false;
          }
        }, "icon", layer === "index" ? `Retirer ${name} de l’index` : `Indexer ${name}`);
        row.append(diff, action);
        changes.append(row);
      }
    }
    for (const [id, tab] of files.tabs) {
      if (!tab.layer) continue;
      const change = (tab.layer === "index" ? staged : local).find(({ name }) => name === tab.name);
      if (change) continue;
      tab.diff = "";
      if (id === files.activeFile) files.renderDiff("");
    }
    files.gitMarks();
  }

  async function perform(route, data) {
    if (changing) return;
    changing = true;
    for (const id of ["git-branch", "git-pull", "git-push"]) $(id).disabled = true;
    try {
      if (route === "git/switch" && dirty()) throw Error(t("Enregistre d’abord tes fichiers ouverts.", "Save your open files first."));
      await api(route, data);
      status(t("Opération Git terminée.", "Git operation completed."));
      if (route !== "git/push") {
        files.diskChanged(files.tabs.keys());
        await files.refreshFiles();
      }
    } catch (error) { report(error); }
    finally {
      changing = false;
      for (const id of ["git-branch", "git-pull", "git-push"]) $(id).disabled = false;
      await refreshGit().catch(report);
    }
  }

  $("git-branch").onchange = () => perform("git/switch", { branch: $("git-branch").value });
  $("git-pull").onclick = () => perform("git/pull");
  $("git-push").onclick = () => perform("git/push");
  $("commit-ai").onclick = async () => {
    const input = $("commit-message");
    const draft = input.value;
    generating = $("commit-ai").disabled = true;
    try {
      const staged = await api("git/staged");
      if (!staged.diff) throw Error(t("Indexe d’abord les changements.", "Stage changes first."));
      const instructions = t('Rédige un titre de commit précis à partir du diff indexé. Réponds uniquement au format JSON {"text":"..."}, sans exécuter de commande.',
        'Write a precise commit subject from the staged diff. Reply only as JSON {"text":"..."} and do not run commands.');
      const { text } = await api("editor/act", { requestId: crypto.randomUUID(),
        agent: $("editor-action-agent").value, model: $("editor-action-model").value.trim(),
        prompt: instructions + "\n\n" + JSON.stringify({ diff: staged.diff, truncated: staged.truncated }) });
      if (input.value !== draft || (await api("git/staged")).digest !== staged.digest || input.value !== draft) {
        throw Error(t("Le message ou l’index a changé pendant la génération.", "The message or index changed during generation."));
      }
      input.value = text.trim().split(/\r?\n/, 1)[0];
      input.focus();
    } catch (error) { report(error); }
    finally { generating = false; $("commit-ai").disabled = $("commit").disabled; }
  };

  $("commit-form").onsubmit = async (event) => {
    event.preventDefault();
    $("commit").disabled = true;
    try {
      await api("commit", { text: $("commit-message").value });
      $("commit-message").value = "";
      status("Commit créé");
    } catch (error) {
      report(error);
    } finally {
      await refreshGit().catch(report);
    }
  };
  return { refresh: refreshGit };
}
