import { $, element, button, status, report, confirmAction } from "./dom.js";
import { t } from "./i18n.js";
import { gitIntegration } from "./git-integration.js";

export function gitPanel({ api, workspace, files, dirty, currentAgent, askAgent }) {
  const integration = gitIntegration({ api, files, dirty, currentAgent, askAgent, perform });
  let gitRevision = 0;
  let changing = false;
  let generating = false;
  const review = $("git-review-picker");
  const reviewForm = $("git-review-form");
  const commits = $("git-review-commit");
  const commitSha = $("git-review-sha");
  const pullRequest = $("git-review-pr");
  const reviewError = $("git-review-error");
  let loadingReview = false;
  const selectedCommit = () => pullRequest.value.trim() ? "" : commitSha.value.trim() || commits.value;
  function commitControls() {
    const full = /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(selectedCommit());
    $("git-copy-sha").disabled = !full || !navigator.clipboard?.writeText;
    $("git-cherry-pick").disabled = $("git-revert-commit").disabled = !full;
  }
  $("git-copy-sha").onclick = () => navigator.clipboard.writeText(selectedCommit())
    .then(() => status(t("Copié dans le presse-papiers."))).catch(report);
  for (const [control, route, question] of [
    ["git-cherry-pick", "git/cherry-pick", "Appliquer ce commit ?"],
    ["git-revert-commit", "git/revert", "Créer un commit qui annule celui-ci ?"],
  ]) $(control).onclick = async () => {
    const id = selectedCommit();
    review.close();
    if (await confirmAction(t(question))) await perform(route, { id });
  };
  $("git-review-open").onclick = async () => {
    if (review.open) return;
    commits.replaceChildren(new Option(t("Choisir un commit", "Choose a commit"), ""));
    pullRequest.value = commitSha.value = reviewError.textContent = "";
    commitControls();
    review.showModal();
    try {
      const recent = await api("git/commits", {});
      if (review.open) {
        const format = new Intl.DateTimeFormat(document.documentElement.lang || "fr", { dateStyle: "short", timeStyle: "short" });
        commits.append(...recent.map(({ id, title, date }) => {
          const timestamp = Date.parse(date);
          const time = Number.isFinite(timestamp) ? format.format(timestamp) : "";
          return new Option([time, title, id.slice(0, 9)].filter(Boolean).join(" · "), id);
        }));
      }
    } catch (error) {
      if (review.open) reviewError.textContent = error.message;
    }
  };
  commits.onchange = () => { if (commits.value) pullRequest.value = commitSha.value = ""; commitControls(); };
  pullRequest.oninput = () => { if (pullRequest.value) commits.value = commitSha.value = ""; commitControls(); };
  commitSha.oninput = () => { if (commitSha.value) commits.value = pullRequest.value = ""; commitControls(); };
  $("git-review-cancel").onclick = () => review.close();
  review.oncancel = (event) => { if (loadingReview) event.preventDefault(); };
  reviewForm.onsubmit = async (event) => {
    event.preventDefault();
    const pr = pullRequest.value.trim();
    const id = pr || commitSha.value.trim() || commits.value;
    if (loadingReview || !id) return;
    loadingReview = true;
    for (const control of reviewForm.elements) control.disabled = true;
    reviewError.textContent = t("Chargement du diff…", "Loading the diff…");
    try {
      const ticket = files.beginNavigation();
      const data = await api("git/review", { kind: pr ? "pr" : "commit", id });
      review.close();
      files.openGitReview(data, ticket);
    } catch (error) { reviewError.textContent = error.message; }
    finally {
      loadingReview = false;
      for (const control of reviewForm.elements) control.disabled = false;
      commitControls();
    }
  };
  async function refreshGit() {
    if (!workspace()?.trusted) {
      $("git-count").textContent = "";
      $("branch").textContent = "";
      $("commit-form").hidden = true;
      $("git-toolbar").hidden = true;
      integration.refresh(null);
      $("git-extras").hidden = true;
      $("git-extras-toggle").setAttribute("aria-expanded", "false");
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
    integration.refresh(info);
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
    const changesFiles = !["git/push", "git/worktree/remove", "git/fetch", "git/tag/create"].includes(route);
    for (const id of ["git-branch", "git-pull", "git-push"]) $(id).disabled = true;
    try {
      if (changesFiles && dirty()) throw Error(t("Enregistre d’abord tes fichiers ouverts.", "Save your open files first."));
      await api(route, data);
      status(t("Opération Git terminée.", "Git operation completed."));
      if (changesFiles) {
        files.diskChanged(files.tabs.keys());
        await files.refreshFiles();
      }
      return true;
    } catch (error) {
      if (changesFiles) files.diskChanged(files.tabs.keys());
      report(error);
      return false;
    }
    finally {
      changing = false;
      for (const id of ["git-branch", "git-pull", "git-push"]) $(id).disabled = false;
      await refreshGit().catch(report);
    }
  }

  $("git-branch").onchange = () => perform("git/switch", { branch: $("git-branch").value });
  $("git-pull").onclick = () => perform("git/pull");
  $("git-fetch").onclick = () => perform("git/fetch");

  async function refreshTags() {
    const tags = await api("git/tags", {});
    $("git-tags").replaceChildren(...tags.map((name) => element("div", name, "history-row")));
    if (!tags.length) $("git-tags").textContent = t("Aucun tag.");
  }
  $("git-extras-toggle").onclick = () => {
    const panel = $("git-extras");
    panel.hidden = !panel.hidden;
    $("git-extras-toggle").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) refreshTags().catch(report);
  };
  $("git-tag-form").onsubmit = async (event) => {
    event.preventDefault();
    const input = $("git-tag-name");
    if (await perform("git/tag/create", { name: input.value.trim() })) {
      input.value = "";
      await refreshTags().catch(report);
    }
  };
  $("git-clean-preview").onclick = async () => {
    try {
      const result = await api("git/clean/preview", {});
      $("git-clean-output").hidden = false;
      $("git-clean-output").textContent = result.trim() || t("Aucun fichier à nettoyer.");
    } catch (error) { report(error); }
  };
  $("git-push").onclick = async () => {
    try {
      const target = await api("git/push/info", {});
      if (!target.rewritten) {
        await perform("git/push");
        return;
      }
      if (await confirmAction(t("Ce push forcé remplacera l’historique déjà publié. Continuer avec vérification de la version distante ?") +
        "\n\n" + target.remote + " · " + target.reference + "\n" + target.previous.slice(0, 12) + " → " + target.head.slice(0, 12))) {
        await perform("git/push", { ...target, force: true, confirmed: true });
      }
    } catch (error) { report(error); }
  };
  async function refreshStashes() {
    if ($("git-stashes").hidden) return;
    const list = $("git-stash-list");
    const entries = await api("git/stash/list", {});
    if ($("git-stashes").hidden) return;
    list.replaceChildren();
    if (!entries.length) list.append(element("p", t("Aucun stash.")));
    for (const { name, id, title } of entries) {
      const row = element("div", "", "history-row");
      row.append(element("span", name + " · " + title), button(t("Récupérer"), async () => {
        if (await confirmAction(t("Récupérer ce stash et le retirer de la liste ?"))) {
          await perform("git/stash/pop", { name, id });
          await refreshStashes();
        }
      }, "outline"));
      list.append(row);
    }
  }
  $("git-stash-toggle").onclick = () => {
    const panel = $("git-stashes");
    panel.hidden = !panel.hidden;
    $("git-stash-toggle").setAttribute("aria-expanded", String(!panel.hidden));
    refreshStashes().catch(report);
  };
  $("git-stash-form").onsubmit = async (event) => {
    event.preventDefault();
    const text = $("git-stash-message").value;
    if (await perform("git/stash/push", { text, untracked: $("git-stash-untracked").checked })) {
      $("git-stash-message").value = "";
    }
    await refreshStashes().catch(report);
  };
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
