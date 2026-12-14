import { t } from "./i18n.js";

export function bindReference(link, reference, open) {
  link.onclick = () => open(reference);
  link.openOutside = () => open({ ...reference, outside: true });
  return link;
}

export function labelExternalAction(action) {
  action.title = action.ariaLabel = t("Ouvrir hors de SVLight") + " · " + action.dataset.externalFile;
}

const references = /\[([^\]\n]+)\]\((<[^>\n]+>|[^)\n]+)\)|`([^`\n]+)`|(?<![\w:/\\.-])((?:\/?[a-zA-Z]:[/\\]|\.\.?[/\\]|\/)?(?:[\w.-]+[/\\])*[\w.-]+\.[\w-]+:\d+(?::\d+|-\d+)?)/g;

export function fileReference(value) {
  let source = value.trim().replace(/^<(.+)>$/, "$1");
  if (/^(?:file:\/\/|vscode:\/\/file\/)/i.test(source)) {
    try {
      source = decodeURIComponent(source.replace(/^vscode:\/\/file\/|^file:\/\/(?=\/)/i, ""));
    } catch {
      return null;
    }
  }
  if (source.includes("://")) return null;
  const [, path, line, column, fragmentLine] = /^(.*?)(?::(\d+)(?::(\d+)|-\d+)?|#L(\d+)(?:-L\d+)?)?$/i.exec(source) || [];
  if (!path) return null;
  const name = path.replaceAll("\\", "/").replace(/^\.\/|^\/(?=[a-z]:\/)/i, "");
  const parts = name.replace(/^[a-z]:\/|^\/{1,2}/i, "").split("/");
  if (!parts.every((part) => part && !part.includes(":") && !/[\x00-\x1f]/.test(part))) return null;
  if (!/\.[\w-]+$|^(?:readme|makefile|dockerfile|license|gemfile)$/i.test(parts.at(-1))) return null;
  const sourceLine = line || fragmentLine;
  return { name, line: Number(sourceLine) || 0, column: Number(column) || 1 };
}

export function editorCommandReferences(text) {
  const variables = new Map();
  const references = new Map();
  for (const line of text.split(/\r?\n/)) {
    const assignment = /^\s*\$([a-z_]\w*)\s*=\s*(.*?)\s*$/i.exec(line);
    if (assignment) {
      const key = assignment[1].toLowerCase();
      const literal = /^(?:'([^']+)'|"([^"$`]+)")$/.exec(assignment[2]);
      if (literal) variables.set(key, literal[1] || literal[2]);
      else variables.delete(key);
      continue;
    }
    const command = /^\s*code(?:\.(?:cmd|exe))?\s+(?:-g|--goto)\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|<>]+))\s*$/i.exec(line);
    if (!command) continue;
    let target = command[1] || command[2] || command[3];
    if (!command[2]) {
      const variable = /^\$([a-z_]\w*)([/\\].+)$/i.exec(target);
      if (variable) {
        const folder = variables.get(variable[1].toLowerCase());
        if (!folder || /[$`]/.test(variable[2])) continue;
        target = folder.replace(/[/\\]+$/, "") + variable[2];
      } else if (/[$`]/.test(target)) continue;
    }
    const reference = fileReference(target);
    if (!reference) continue;
    references.set(JSON.stringify(reference), reference);
    if (references.size === 20) break;
  }
  return [...references.values()];
}

export function appendReferences(node, text, open) {
  let offset = 0;
  for (const match of text.matchAll(references)) {
    node.append(text.slice(offset, match.index));
    const reference = fileReference(match[2] || match[3] || match[4]);
    if (reference) {
      const link = document.createElement("button");
      link.className = "path-link";
      link.type = "button";
      link.textContent = match[1] || match[3] || match[4];
      link.title = reference.name + (reference.line ? ":" + reference.line : "");
      bindReference(link, reference, open);
      node.append(link);
    } else {
      node.append(match[0]);
    }
    offset = match.index + match[0].length;
  }
  node.append(text.slice(offset));
}

export async function formatAgentReply(node, text, root, open) {
  node.textContent = text;
  try {
    const { markdown } = await import("./markdown.js");
    if (node.textContent !== text) return;
    node.replaceChildren(markdown(text, root, open));
    node.classList.add("rendered-markdown");
  } catch {
    if (node.textContent !== text) return;
    node.replaceChildren();
    appendReferences(node, text, open);
  }
  for (const link of node.querySelectorAll(".path-link")) {
    if (!link.openOutside) continue;
    const action = document.createElement("button");
    action.type = "button";
    action.className = "external-file-action";
    action.textContent = "↗";
    action.dataset.externalFile = link.title;
    labelExternalAction(action);
    action.onclick = link.openOutside;
    link.after(action);
  }
}
