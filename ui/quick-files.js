import { $, button, report } from "./dom.js";
import { t } from "./i18n.js";

function score(path, query) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name === query) return 1000;
  if (name.startsWith(query)) return 850 - name.length / 5;
  if (name.includes(query)) return 650 - name.indexOf(query);
  if (path.includes(query)) return 500 - path.indexOf(query) / 5;
  let at = 0, value = 100, previous = -2;
  for (const letter of query) {
    const index = path.indexOf(letter, at);
    if (index === -1) return -Infinity;
    value += (index === previous + 1 ? 10 : 0) +
      (index === 0 || "/-_. ".includes(path[index - 1]) ? 5 : 0) - (index - at) / 2;
    previous = index;
    at = index + 1;
  }
  return value;
}

export function quickFiles({ api, open, canOpen, recent, read }) {
  const dialog = $("quick-files");
  const input = $("quick-files-query");
  const results = $("quick-files-results");
  let cache = [], stamp = 0, matches = [], selected = 0, insert, loading;

  function render() {
    const query = input.value.trim().toLocaleLowerCase().replaceAll("\\", "/");
    const top = recent();
    matches = query ? [...new Set([...top, ...cache])]
      .map((path) => [score(path.toLocaleLowerCase(), query), path])
      .filter(([value]) => Number.isFinite(value)).sort(([a], [b]) => b - a)
      .slice(0, 60).map(([, path]) => path)
      : [...new Set([...top, ...cache.slice(0, 60)])].slice(0, 60);
    selected = Math.max(0, Math.min(selected, matches.length - 1));
    results.replaceChildren(...matches.map((path, index) => {
      const item = button(path, () => pick(index), "history-row");
      item.id = "quick-file-" + index;
      item.setAttribute("role", "option");
      item.title = path;
      return item;
    }));
    $("quick-files-state").textContent = matches.length ? "" : loading
      ? t("Indexation…", "Indexing…") : t("Aucun fichier trouvé.", "No files found.");
    highlight();
  }

  function highlight() {
    for (const [index, row] of [...results.children].entries()) row.setAttribute("aria-selected", String(index === selected));
    const row = results.children[selected];
    if (row) {
      input.setAttribute("aria-activedescendant", row.id);
      row.scrollIntoView({ block: "nearest" });
    } else input.removeAttribute("aria-activedescendant");
  }

  function pick(index) {
    const path = matches[index];
    if (!path) return;
    const handler = insert;
    dialog.close();
    if (handler) handler(path);
    else open(path).catch(report);
  }

  function show(handler) {
    if (!canOpen() || document.querySelector("dialog[open]")) return;
    insert = handler;
    input.value = "";
    input.placeholder = handler ? t("Mentionner un fichier", "Mention a file") : t("Ouvrir un fichier", "Open a file");
    selected = 0;
    dialog.showModal();
    input.focus();
    if (Date.now() - stamp > 5000 && !loading) {
      loading = api("files/quick").then(({ files }) => {
        cache = files;
        stamp = Date.now();
      }).catch(report).finally(() => { loading = undefined; if (dialog.open) render(); });
    }
    render();
  }

  input.oninput = () => { selected = 0; render(); };
  input.onkeydown = (event) => {
    if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Enter") pick(selected);
    else if (matches.length) {
      selected = (selected + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      highlight();
    }
  };
  $("quick-files-close").onclick = () => dialog.close();

  function bindMentions(composer) {
    composer.addEventListener("input", (event) => {
      if (event.data !== "@" || event.isComposing) return;
      const end = composer.selectionStart;
      const text = composer.value;
      if (!/(^|\s)@$/.test(text.slice(0, end))) return;
      show((path) => {
        if (composer.value !== text) return;
        composer.setRangeText("@" + JSON.stringify(path) + " ", end - 1, end, "end");
        composer.focus();
      });
    });
  }

  async function withMentions(text) {
    const names = [...new Set([...text.matchAll(/(?:^|\s)@("(?:[^"\\]|\\.)+"|[\w./-]+\.[\w-]+)/g)]
      .map(([, value]) => value.startsWith('"') ? parsePath(value) : value).filter(Boolean))].slice(0, 4);
    if (!names.length) return text;
    const context = await Promise.all(names.map(async (name) => {
      try {
        const text = await read(name);
        return { name, content: text.slice(0, 3500), truncated: text.length > 3500 };
      } catch { return { name, unavailable: true }; }
    }));
    return text + "\n\n" + t("Extraits des fichiers mentionnés", "Excerpts from mentioned files") + "\n" + JSON.stringify(context);
  }

  return { show, bindMentions, withMentions };
}

function parsePath(value) {
  try { return JSON.parse(value); } catch { return null; }
}
