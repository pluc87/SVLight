import { button, element, status } from "./dom.js";
import { t } from "./i18n.js";

const maxInput = 128 * 1024;
const maxOutput = 512 * 1024;

function recentOutput(buffer) {
  const lines = [];
  let length = 0;
  for (let row = buffer.length - 1; row >= Math.max(0, buffer.length - 1000); row--) {
    const wrapped = buffer.getLine(row + 1)?.isWrapped;
    const text = buffer.getLine(row)?.translateToString(!wrapped) || "";
    length += text.length + 1;
    if (length > maxInput) break;
    lines.push(text + (wrapped ? "" : "\n"));
  }
  return lines.reverse().join("");
}

export function lastJson(text) {
  if (text.length > maxInput) return;
  let latest;
  let end = 0;
  let scanned = 0;
  const delimiters = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g;
  for (const match of text.matchAll(/^[ \t]*(?=[{\[])/gm)) {
    const start = match.index + match[0].length;
    if (start < end) continue;
    delimiters.lastIndex = start;
    const stack = [];
    let previous = start;
    for (let token; (token = delimiters.exec(text));) {
      scanned += delimiters.lastIndex - previous;
      if (scanned > maxInput * 3) return latest;
      previous = delimiters.lastIndex;
      const char = token[0];
      if (char === "{" || char === "[") {
        stack.push(char === "{" ? "}" : "]");
        if (stack.length > 64) break;
      } else if (char === "}" || char === "]") {
        if (stack.pop() !== char) break;
        if (!stack.length) {
          const value = text.slice(start, delimiters.lastIndex);
          try {
            JSON.parse(value);
            latest = value;
            end = delimiters.lastIndex;
          } catch { /* The output can also contain shell prompts and logs. */ }
          break;
        }
      }
    }
  }
  return latest;
}

export function prettyJson(source) {
  const tokens = source.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]|[^\s{}\[\],:]+/g) || [];
  let depth = 0;
  let length = 0;
  const parts = [];
  const line = () => "\n" + "  ".repeat(depth);
  for (const [index, token] of tokens.entries()) {
    const previous = tokens[index - 1];
    const closing = token === "}" || token === "]";
    const empty = previous === "{" && token === "}" || previous === "[" && token === "]";
    if (closing) depth--;
    const indent = !empty && (closing || previous === "{" || previous === "[" || previous === ",");
    const prefix = indent ? line() : previous === ":" ? " " : "";
    if ((length += prefix.length + token.length) > maxOutput) return;
    const kind = token.startsWith('"') ? tokens[index + 1] === ":" ? "key" : "string"
      : /^(?:true|false|null|-?\d)/.test(token) ? "literal" : "";
    parts.push({ prefix, token, kind });
    if (token === "{" || token === "[") depth++;
  }
  return parts;
}

export function viewTerminalJson(terminal, selection) {
  const json = lastJson(selection?.trim() || recentOutput(terminal.buffer.active));
  const parts = json && prettyJson(json);
  if (!parts) {
    status(t("Aucun objet ou tableau JSON complet dans ce texte."), true);
    return;
  }
  const dialog = element("dialog", "", "result-dialog terminal-json");
  const bar = element("div", "", "bar");
  const title = element("strong", t("JSON du terminal"));
  const output = element("pre");
  output.tabIndex = 0;
  output.setAttribute("aria-label", title.textContent);
  if (parts.length > 6000) output.textContent = parts.map(({ prefix, token }) => prefix + token).join("");
  else for (const { prefix, token, kind } of parts) {
    if (prefix) output.append(prefix);
    output.append(kind ? element("span", token, "json-" + kind) : token);
  }
  const actions = element("div", "", "terminal-json-actions");
  actions.append(button(t("Tout sélectionner"), () => {
    output.focus();
    const range = document.createRange();
    range.selectNodeContents(output);
    const selected = document.getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
  }));
  if (navigator.clipboard?.writeText) actions.append(button(t("Copier"), async () => {
    await navigator.clipboard.writeText(output.textContent);
    status(t("Copié dans le presse-papiers."));
  }));
  actions.append(button(t("Fermer"), () => dialog.close(), "", t("Fermer") + " (Échap)"));
  bar.append(title, actions);
  dialog.append(bar, output);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
