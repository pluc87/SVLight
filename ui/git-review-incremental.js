import { button, element, report } from "./dom.js";
import { t } from "./i18n.js";

const storage = "vslight.gitReviewBaselines";
const budget = 1_100_000;

export function splitReviewPatch(patch) {
  const starts = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm)].map(({ index }) => index);
  return {
    header: patch.slice(0, starts[0] ?? patch.length),
    hunks: starts.map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length)),
  };
}

function read() {
  try {
    const records = JSON.parse(localStorage.getItem(storage) || "[]");
    return Array.isArray(records) ? records : [];
  } catch { return []; }
}

function unmatched(a, b) {
  const key = (part) => part.replace(/^@@ [^\n]*\n/, "");
  const other = new Map();
  for (const part of b) other.set(key(part), (other.get(key(part)) || 0) + 1);
  return a.filter((part) => {
    const content = key(part);
    const count = other.get(content);
    if (!count) return true;
    other.set(content, count - 1);
    return false;
  });
}

export function changedReviewFiles(previous, files, truncated) {
  const old = new Map(previous.files);
  const result = [];
  for (const file of files) {
    const before = old.get(file.path);
    old.delete(file.path);
    if (before === undefined && previous.truncated) {
      result.push({ path: file.path, file, state: "À vérifier", before });
    } else if (before !== file.patch) {
      const current = splitReviewPatch(file.patch);
      const saved = splitReviewPatch(before || "");
      const newer = unmatched(current.hunks, saved.hunks);
      const older = unmatched(saved.hunks, current.hunks);
      const header = (patch) => patch.hunks.length
        ? patch.header.replace(/^index [0-9a-f]+\.\.[0-9a-f]+/gm, "index")
        : patch.header;
      if (before === undefined || newer.length || older.length || header(saved) !== header(current)) {
        result.push({ path: file.path, file, state: before === undefined ? "Ajouté au diff" : "Diff modifié",
          before: before === undefined ? "" : saved.header + older.join(""),
          after: current.header + newer.join("") });
      }
    }
  }
  for (const [path, patch] of old) result.push({ path, state: truncated ? "À vérifier" : "Sorti du diff", before: patch });
  return result;
}

export function incrementalReview(tab, openFile, changed) {
  const { source, files } = tab;
  if (!source.pullRequest) return;
  const key = JSON.stringify([tab.reviewScope, source.repository, source.pullRequest]);
  const previous = read().find((record) => record?.key === key);
  const details = element("details", "", "git-review-incremental");
  details.open = Boolean(tab.incrementalOpen);
  details.ontoggle = () => { tab.incrementalOpen = details.open; };
  const title = element("summary", t("Depuis la dernière revue"));
  const body = element("div", "", "git-review-incremental-body");
  details.append(title, body);
  const same = previous?.digest === source.digest && previous.revision === source.revision;
  const save = button(t("Marquer cette version comme relue"), async () => {
    save.disabled = true;
    const entry = { key, digest: source.digest, revision: source.revision, truncated: source.truncated,
      date: Date.now(), files: files.map(({ path, patch }) => [path, patch]) };
    const store = () => {
      const records = [entry];
      let size = JSON.stringify(entry).length;
      if (size >= budget) throw Error(t("Ce diff est trop volumineux pour être mémorisé."));
      for (const record of read().filter((item) => item?.key !== key).slice(0, 11)) {
        size += JSON.stringify(record).length;
        if (size < budget) records.push(record);
        else break;
      }
      localStorage.setItem(storage, JSON.stringify(records));
    };
    try {
      if (navigator.locks) await navigator.locks.request(storage, store);
      else store();
      changed();
    } catch (error) {
      save.disabled = false;
      report(error);
    }
  }, "outline");
  save.disabled = same;
  body.append(save);
  if (!previous) body.append(element("p", t("Marque cette version comme relue pour comparer les prochaines mises à jour.")));
  else {
    const date = new Intl.DateTimeFormat(document.documentElement.lang || "fr", { dateStyle: "short", timeStyle: "short" });
    body.append(element("p", t("Version relue le") + " " + date.format(previous.date)));
    if (previous.truncated || source.truncated) body.append(element("p", t("Comparaison partielle. Un des diffs est tronqué.")));
    const list = same ? [] : changedReviewFiles(previous, files, source.truncated);
    if (!list.length) body.append(element("p", t("Aucun changement de diff repéré.")));
    else title.textContent += " · " + list.length;
    for (const item of list) {
      const row = element("details", "", "git-review-incremental-file");
      row.append(element("summary", t(item.state) + " · " + item.path));
      row.ontoggle = () => {
        if (!row.open || row.childElementCount > 1) return;
        for (const [label, patch] of [["Version relue", item.before], ["Version actuelle", item.after]]) {
          if (patch) row.append(element("strong", t(label)), element("pre", patch));
        }
        if (item.file) row.append(button(t("Ouvrir le diff actuel"), () => openFile(item.file), "outline"));
      };
      body.append(row);
    }
  }
  return details;
}
