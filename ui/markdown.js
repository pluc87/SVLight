import { micromark } from "micromark";
import { gfmTable, gfmTableHtml } from "micromark-extension-gfm-table";
import { appendReferences, fileReference } from "./agent-links.js";
import { status } from "./dom.js";
import { t } from "./i18n.js";
import { isWebAddress, webAddresses } from "./web-links.js";

function appendLinks(fragment, text, openFile) {
  const appendText = (value) => openFile ? appendReferences(fragment, value, openFile) : fragment.append(value);
  let offset = 0;
  for (const { address, index } of webAddresses(text)) {
    appendText(text.slice(offset, index));
    const link = document.createElement("a");
    link.className = "web-link";
    link.setAttribute("href", address);
    link.textContent = address;
    fragment.append(link);
    offset = index + address.length;
  }
  appendText(text.slice(offset));
}

function destinationReference(target) {
  if (!/^(?:file:|vscode:)/i.test(target)) {
    try { target = decodeURIComponent(target); } catch { /* Keep the original link. */ }
  }
  return fileReference(target);
}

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
    if (isWebAddress(anchor.getAttribute("href") || "")) {
      anchor.classList.add("web-link");
      continue;
    }
    anchor.addEventListener("click", (event) => {
      event.preventDefault();
      status(t("Ce lien ne peut pas être ouvert dans l’éditeur.", "This link cannot be opened in the editor."));
    });
    anchor.addEventListener("auxclick", (event) => event.preventDefault());
  }
  const destinations = new Map();
  const openFile = root && open;
  if (openFile && body.querySelector('a[href=""]')) {
    const label = document.createElement("template");
    for (const match of text.matchAll(/\[([^\]\n]+)\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
      const target = match[2].replace(/^<(.+)>$/, "$1");
      const reference = destinationReference(target);
      label.innerHTML = micromark("[" + match[1] + "](/)", { allowDangerousHtml: false, allowDangerousProtocol: false });
      const title = label.content.querySelector("a")?.textContent;
      if (title) destinations.set(title, destinations.has(title) ? null : reference);
    }
  }
  for (const anchor of openFile ? body.querySelectorAll("a:not(.web-link), :not(pre) > code") : []) {
    if (anchor.tagName === "CODE" && anchor.closest("a")) continue;
    const target = anchor.getAttribute("href");
    const reference = target === null ? fileReference(anchor.textContent) :
      target ? destinationReference(target) : destinations.get(anchor.textContent);
    if (!reference) continue;
    const link = document.createElement("button");
    link.className = "path-link";
    link.type = "button";
    link.textContent = anchor.textContent;
    link.title = reference.name + (reference.line ? ":" + reference.line : "");
    link.onclick = () => openFile(reference);
    anchor.replaceWith(link);
  }
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const paths = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/https?:\/\/|:\d/i.test(node.textContent) && !node.parentElement?.closest("a,code,pre,button")) paths.push(node);
  }
  for (const path of paths) {
    const fragment = document.createDocumentFragment();
    appendLinks(fragment, path.textContent, openFile);
    path.replaceWith(fragment);
  }
  return body;
}
