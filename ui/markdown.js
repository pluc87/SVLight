import { micromark } from "micromark";
import { gfmTable, gfmTableHtml } from "micromark-extension-gfm-table";
import { appendReferences, fileReference } from "./agent-links.js";
import { status } from "./dom.js";
import { t } from "./i18n.js";

export function markdown(text, root, open) {
  const template = document.createElement("template");
  template.innerHTML = micromark(text, {
    allowDangerousHtml: false,
    allowDangerousProtocol: false,
    extensions: [gfmTable()],
    htmlExtensions: [gfmTableHtml()],
  });
  const body = template.content;
  for (const table of body.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-table";
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  const diagrams = [...body.querySelectorAll("pre > code.language-mermaid")];
  if (diagrams.length) import("./markdown-diagrams.js").then(({ drawDiagrams }) => drawDiagrams(diagrams)).catch(() => {});
  for (const anchor of body.querySelectorAll("a")) {
    anchor.addEventListener("click", (event) => {
      event.preventDefault();
      status(t("Ce lien ne peut pas être ouvert dans l’éditeur.", "This link cannot be opened in the editor."));
    });
    anchor.addEventListener("auxclick", (event) => event.preventDefault());
  }
  if (!root || !open) return body;

  const destinations = new Map();
  for (const match of text.matchAll(/\[([^\]\n]+)\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
    let target = match[2];
    try { if (!/^(?:file:|vscode:)/i.test(target)) target = decodeURIComponent(target); } catch {}
    const reference = fileReference(target);
    if (reference) destinations.set(match[1], destinations.has(match[1]) ? null : reference);
  }
  for (const anchor of body.querySelectorAll("a, :not(pre) > code")) {
    let target = anchor.getAttribute("href") ?? anchor.textContent;
    if (anchor.tagName === "A" && !/^(?:file:|vscode:)/i.test(target)) {
      try { target = decodeURIComponent(target); } catch { /* Keep the original link. */ }
    }
    const reference = fileReference(target) || (!target && destinations.get(anchor.textContent));
    if (!reference) continue;
    const link = document.createElement("button");
    link.className = "path-link";
    link.type = "button";
    link.textContent = anchor.textContent;
    link.title = reference.name + (reference.line ? ":" + reference.line : "");
    link.onclick = () => open(reference);
    anchor.replaceWith(link);
  }
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const paths = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/:\d/.test(node.textContent) && !node.parentElement?.closest("a,code,pre,button")) paths.push(node);
  }
  for (const path of paths) {
    const fragment = document.createDocumentFragment();
    appendReferences(fragment, path.textContent, open);
    path.replaceWith(fragment);
  }
  return body;
}
