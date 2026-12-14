import { micromark } from "micromark";
import { gfmTable, gfmTableHtml } from "micromark-extension-gfm-table";
import { appendReferences, bindReference, editorCommandReferences, fileReference } from "./agent-links.js";
import { basename, button, element, status } from "./dom.js";
import { t } from "./i18n.js";
import { isWebAddress, webAddresses } from "./web-links.js";

function appendLinks(fragment, text, openFile) {
  const appendText = (value) => openFile ? appendReferences(fragment, value, openFile) : fragment.append(value);
  let offset = 0;
  for (const { address, index } of webAddresses(text)) {
    appendText(text.slice(offset, index));
    const link = document.createElement("a");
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

// Render only empty named anchors from the escaped Markdown text. The names
// stay local to this rendering, so a document cannot create workbench IDs.
const namedAnchor = /<a[ \t]+id[ \t]*=[ \t]*(["'])([\p{L}\p{N}_][\p{L}\p{N}\p{M}_.:-]{0,127})\1[ \t]*>[ \t\r\n]*<\/a[ \t]*>/giu;

function appendContent(fragment, text, openFile, anchors) {
  let offset = 0;
  for (const match of text.matchAll(namedAnchor)) {
    appendLinks(fragment, text.slice(offset, match.index), openFile);
    const marker = element("span", "", "markdown-anchor");
    marker.setAttribute("aria-hidden", "true");
    if (!anchors.has(match[2])) anchors.set(match[2], marker);
    fragment.append(marker);
    offset = match.index + match[0].length;
  }
  appendLinks(fragment, text.slice(offset), openFile);
}

function addHeadingAnchors(body, anchors) {
  const slugs = new Set();
  const nextSuffix = new Map();
  for (const heading of body.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const base = heading.textContent.normalize("NFC").trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s/g, "-");
    if (!base) continue;
    let slug = base;
    let suffix = nextSuffix.get(base) || 1;
    while (slugs.has(slug)) slug = `${base}-${suffix++}`;
    nextSuffix.set(base, suffix);
    slugs.add(slug);
    if (!anchors.has(slug)) {
      anchors.set(slug, heading);
      heading.classList.add("markdown-anchor");
    }
  }
}

function documentFragment(href) {
  if (href.startsWith("#")) return href;
  if (!isWebAddress(href)) return "";
  const url = new URL(href);
  return url.origin === location.origin && url.pathname === location.pathname && url.search === location.search
    ? url.hash : "";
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
  const anchors = new Map();
  const openFile = root && open;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const paths = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/https?:\/\/|:\d|<a[ \t]/i.test(node.textContent) && !node.parentElement?.closest("a,code,pre,button")) paths.push(node);
  }
  for (const path of paths) {
    const fragment = document.createDocumentFragment();
    appendContent(fragment, path.textContent, openFile, anchors);
    path.replaceWith(fragment);
  }
  addHeadingAnchors(body, anchors);
  for (const anchor of body.querySelectorAll("a")) {
    const href = anchor.getAttribute("href") || "";
    const fragment = documentFragment(href);
    if (fragment) {
      anchor.classList.add("markdown-fragment");
      anchor.addEventListener("click", (event) => {
        event.preventDefault();
        let name = fragment.slice(1);
        try { name = decodeURIComponent(name); } catch { /* Keep the literal fragment. */ }
        const destination = anchors.get(name) || anchors.get(name.normalize("NFC"));
        if (destination) destination.scrollIntoView({ block: "start", inline: "nearest" });
        else status(t("Ancre Markdown introuvable."));
      });
      anchor.addEventListener("auxclick", (event) => event.preventDefault());
      continue;
    }
    if (isWebAddress(href)) {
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
  for (const code of openFile ? body.querySelectorAll("pre > code:not(.language-mermaid)") : []) {
    const references = editorCommandReferences(code.textContent);
    if (!references.length) continue;
    const actions = element("div", "", "editor-command-links");
    for (const reference of references) {
      const location = reference.name + (reference.line ? ":" + reference.line : "");
      const label = basename(location);
      actions.append(bindReference(button(t("Ouvrir dans SVLight") + " · " + label, () => openFile(reference), "path-link", location), reference, openFile));
    }
    code.parentElement.after(actions);
  }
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
  for (const anchor of openFile ? body.querySelectorAll("a:not(.web-link, .markdown-fragment), :not(pre) > code") : []) {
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
    bindReference(link, reference, openFile);
    anchor.replaceWith(link);
  }
  return body;
}
