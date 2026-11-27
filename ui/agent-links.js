const references = /\[([^\]\n]+)\]\((<[^>\n]+>|[^)\n]+)\)|`([^`\n]+)`|(?<![\w:/\\.-])((?:[a-zA-Z]:[/\\]|\.\.?[/\\]|\/)?(?:[\w.-]+[/\\])*[\w.-]+\.[\w-]+:\d+(?::\d+)?)/g;

export function fileReference(value) {
  let source = value.trim().replace(/^<(.+)>$/, "$1");
  if (/^(?:file:\/\/|vscode:\/\/file\/)/i.test(source)) {
    try {
      source = decodeURIComponent(source.replace(/^vscode:\/\/file\/|^file:\/\/(?=\/)/i, ""));
      if (/^\/[a-z]:/i.test(source)) source = source.slice(1);
    } catch {
      return null;
    }
  }
  if (source.includes("://")) return null;
  const [, path, line, column] = /^(.*?)(?::(\d+)(?::(\d+))?|#L(\d+)(?:-L\d+)?)?$/i.exec(source) || [];
  if (!path) return null;
  const name = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const parts = name.replace(/^[a-z]:\/|^\/{1,2}/i, "").split("/");
  if (!parts.every((part) => part && !part.includes(":") && !/[\x00-\x1f]/.test(part))) return null;
  if (!/\.[\w-]+$|^(?:readme|makefile|dockerfile|license|gemfile)$/i.test(parts.at(-1))) return null;
  const sourceLine = line || source.match(/#L(\d+)(?:-L\d+)?$/i)?.[1];
  return { name, line: Number(sourceLine) || 0, column: Number(column) || 1 };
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
      link.onclick = () => open(reference);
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
}
