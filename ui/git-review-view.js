import { $, button, element } from "./dom.js";
import { t } from "./i18n.js";
import { gitReviewAnalysis } from "./git-review-analysis.js";
import { incrementalReview, splitReviewPatch } from "./git-review-incremental.js";

const groups = [
  ["Contrats et configuration", "Contracts and configuration"],
  ["Implémentation", "Implementation"],
  ["Tests", "Tests"],
  ["Documentation", "Documentation"],
  ["Dépendances verrouillées et artefacts", "Lockfiles and generated files"],
];

function groupFor(path) {
  if (/(^|\/)(dist|generated|vendor|node_modules)(\/|$)|(?:\.min\.[^/]+|\.lock|lock\.json|lock\.yaml|\.snap)$/.test(path)) return 4;
  if (/(^|\/)(?:tests?|__tests__|spec|fixtures?)(\/|$)|[._-](?:test|spec)\.[^/]+$/.test(path)) return 2;
  if (/(^|\/)(?:docs|documentation)(\/|$)|\.(?:md|rst|adoc)$/.test(path)) return 3;
  if (/(^|\/)(?:\.github|api|migrations?|schemas?|config)(\/|$)|\.(?:proto|sql|tf)$|(^|\/)(?:package\.json|Cargo\.toml|pyproject\.toml|Dockerfile)$/.test(path)) return 0;
  return 1;
}

export function reviewFiles(diff) {
  return diff.split(/(?=^diff --(?:git|cc|combined) )/m).filter((patch) => patch.trim()).map((patch, index) => {
    const path = (/^rename to (.+)$/m.exec(patch)?.[1] || /^\+\+\+ b\/(.+)$/m.exec(patch)?.[1] ||
      /^--- a\/(.+)$/m.exec(patch)?.[1] || / b\/(.+)$/m.exec(patch.split("\n", 1)[0])?.[1] || "Diff " + (index + 1)).trimEnd();
    let added = 0, removed = 0, hunks = 0;
    for (const line of patch.split("\n")) {
      if (line.startsWith("@@ ")) hunks++;
      else if (hunks && line.startsWith("+")) added++;
      else if (hunks && line.startsWith("-")) removed++;
    }
    return { path, patch, index, added, removed, group: groupFor(path.toLowerCase()) };
  }).sort((a, b) => a.group - b.group || (b.added + b.removed) - (a.added + a.removed) || a.path.localeCompare(b.path));
}

const modes = [
  ["overview", "Vue d’ensemble", "Overview", p => p("Objectif, impact principal et couverture des tests. Maximum six puces.", "Cover the purpose, main impact, and test coverage in at most six bullets.")],
  ["guided", "Revue guidée", "Guided review", p => p("Résumé, décisions techniques, zones à relire dans l’ordre, risques et tests.", "Summarize technical decisions, areas to review in order, risks, and tests.")],
  ["full", "Diff complet", "Full diff", p => p("Analyse détaillée par thème avec chemins, risques, cas limites et vérifications concrètes.", "Analyze by theme with paths, risks, edge cases, and concrete checks.")],
];

export function gitReviewView({ api, settings, scope, trusted }) {
  const host = $("git-review-summary");
  let active;
  let activeDiff;
  const analysis = gitReviewAnalysis({ api, settings, scope, trusted });

  function render(tab, showDiff = () => {}, focusDiff = false) {
    active = tab;
    activeDiff = showDiff;
    host.hidden = !tab;
    host.replaceChildren();
    if (!tab) return;
    const { source, files, mode } = tab;
    const openFile = (file, hunk) => {
      tab.selected = file.index;
      tab.reviewTarget = { file, hunk };
      render(tab, showDiff, true);
    };
    const [added, removed] = files.reduce(([a, b], file) => [a + file.added, b + file.removed], [0, 0]);
    const bar = element("header", "", "git-review-heading");
    const selector = element("select");
    selector.ariaLabel = t("Niveau de détail", "Detail level");
    selector.replaceChildren(...modes.map(([id, fr, en]) => new Option(t(fr, en), id)));
    selector.value = mode;
    selector.onchange = () => { tab.mode = selector.value; tab.reviewTarget = undefined; render(tab, showDiff); };
    bar.append(element("h2", source.title || source.context), selector);
    host.append(bar, element("p", [source.repository, source.context, files.length + " " + t("fichiers", "files"),
      "+" + added, "−" + removed].filter(Boolean).join(" · ")));
    if (source.truncated) host.append(element("p", t("Diff tronqué. Les chiffres décrivent la partie chargée.", "Diff truncated. Counts describe the loaded portion."), "group-label"));
    const index = element("ol", "", "git-review-order");
    for (const [indexGroup, fileGroup] of groups.entries()) {
      const related = files.filter((file) => file.group === indexGroup);
      if (!related.length) continue;
      const row = element("li");
      row.append(element("strong", t(...fileGroup) + " · " + related.length));
      if (mode !== "full" || indexGroup < 2) {
        for (const file of related.slice(0, mode === "overview" ? 2 : 200)) {
          const open = button(file.path, () => openFile(file));
          open.setAttribute("aria-pressed", String(mode === "guided" && tab.selected === file.index));
          row.append(open);
        }
      }
      index.append(row);
    }
    host.append(index);
    if (files.length && files.every((file) => file.group !== 2)) {
      host.append(element("p", t("Aucun fichier de test repéré dans ce diff.", "No test files identified in this diff.")));
    }
    if (tab.reviewScope === scope()) {
      const incremental = incrementalReview(tab, openFile, () => { if (active === tab) render(tab, activeDiff); });
      if (incremental) host.append(incremental);
      host.append(analysis(tab, modes.find(([id]) => id === mode)[3], () => {
        if (active === tab && active.mode === mode) render(tab, activeDiff);
      }, openFile));
    }
    const file = files.find(({ index }) => index === tab.selected);
    const target = tab.reviewTarget;
    if (target) {
      const row = element("div", "", "git-review-target");
      row.append(element("strong", target.file.path + (target.hunk ? " · " + t("Bloc") + " " + target.hunk : "")));
      if (target.hunk) row.append(button(t("Voir tout le fichier"), () => openFile(target.file), "outline"));
      if (mode !== "guided") row.append(button(t("Revenir à la vue du mode"), () => {
        tab.reviewTarget = undefined;
        render(tab, showDiff);
      }, "outline"));
      host.append(row);
      const patch = target.hunk ? splitReviewPatch(target.file.patch) : undefined;
      showDiff(patch ? patch.header + patch.hunks[target.hunk - 1] : target.file.patch, focusDiff);
    } else {
      showDiff(mode === "overview" ? null : mode === "guided" ? file?.patch || "" : files.map(({ patch }) => patch).join("\n"));
    }
  }

  document.addEventListener("vslight:languagechange", () => { if (active) render(active, activeDiff); });
  return { render };
}
