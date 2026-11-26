import { autocompletion, closeBrackets, closeBracketsKeymap, completeAnyWord, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment } from "@codemirror/commands";
import { bracketMatching, ensureSyntaxTree, foldGutter, foldKeymap, HighlightStyle, indentOnInput, language as activeLanguage, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { linter, lintGutter, lintKeymap } from "@codemirror/lint";
import { languageFor } from "./language-services.js";
import { gotoLine, highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, RangeSet, StateEffect, StateField, Text } from "@codemirror/state";
import { EditorView, GutterMarker, crosshairCursor, drawSelection, highlightActiveLine, highlightActiveLineGutter, hoverTooltip, keymap, lineNumberMarkers, lineNumbers, rectangularSelection } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";
import { codeActionHandlers, editorMenu, focusReplace, navigateSymbol, projectSearchHandlers, reviewHandlers, semanticNavigationHandlers } from "./editor-menu.js";
import { symbolOutline } from "./editor-symbols.js";
import { reviewLine } from "./review-notes.js";

class ReviewMarker extends GutterMarker {
  elementClass = "cm-reviewed-line";
}

const reviewMarker = new ReviewMarker();
class DiffMarker extends GutterMarker {
  constructor(kind) { super(); this.elementClass = "cm-git-" + kind; }
}
const diffMarkers = Object.fromEntries(["added", "removed", "changed"].map((kind) => [kind, new DiffMarker(kind)]));
const setGitMarkers = StateEffect.define();
const gitMarkers = StateField.define({
  create: () => RangeSet.empty,
  update(markers, transaction) {
    const replacement = transaction.effects.find((effect) => effect.is(setGitMarkers));
    return replacement ? replacement.value : markers.map(transaction.changes);
  },
  provide: (field) => lineNumberMarkers.from(field),
});
const setReviewMarkers = StateEffect.define();
const reviewMarkers = StateField.define({
  create: () => RangeSet.empty,
  update(markers, transaction) {
    const replacement = transaction.effects.find((effect) => effect.is(setReviewMarkers));
    return replacement ? replacement.value : markers.map(transaction.changes);
  },
  provide: (field) => lineNumberMarkers.from(field),
});

const lspConfig = new Compartment();
const lineWrap = new Compartment();
const setLspDiagnostics = StateEffect.define();
const lspDiagnostics = StateField.define({
  create: () => [],
  update(values, transaction) {
    const effect = transaction.effects.find((entry) => entry.is(setLspDiagnostics));
    return effect ? effect.value : transaction.docChanged ? [] : values;
  },
});

function lspOffset(doc, position) {
  if (!Number.isSafeInteger(position?.line) || position.line < 0 || position.line >= doc.lines ||
      !Number.isSafeInteger(position.character) || position.character < 0) return null;
  const line = doc.line(position.line + 1);
  return Math.min(line.to, line.from + position.character);
}

export function applyLspDiagnostics(view, values) {
  const doc = view.state.doc;
  const results = [];
  for (const entry of values) {
    const from = lspOffset(doc, entry.range?.start);
    const to = lspOffset(doc, entry.range?.end);
    if (from == null || to == null || from > to || !entry.message) continue;
    results.push({ from, to, message: entry.message, source: "LSP",
      severity: ({ 1: "error", 2: "warning", 3: "info", 4: "hint" })[entry.severity] || "error" });
  }
  view.dispatch({ effects: setLspDiagnostics.of(results) });
}

function lspFeatures(query) {
  const source = async (context) => {
    const word = context.matchBefore(/[\p{L}\p{N}_$]+/u);
    if (!context.explicit && !word || !context.view) return null;
    const response = await query("completion", context.pos, context.view).catch(() => null);
    if (context.aborted || !response) return null;
    const items = Array.isArray(response) ? response : response.items;
    if (!items?.length) return null;
    const options = items.slice(0, 100).filter((item) => typeof item.label === "string" && item.insertTextFormat !== 2)
      .map((item) => {
        const text = item.textEdit?.newText ?? item.insertText ?? item.label;
        const range = item.textEdit?.range ?? item.textEdit?.insert;
        return { label: item.label, detail: item.detail?.slice?.(0, 100),
          apply(view, _, from, to) {
            const start = lspOffset(view.state.doc, range?.start) ?? from;
            const end = lspOffset(view.state.doc, range?.end) ?? to;
            if (start <= end && typeof text === "string") {
              const insert = view.state.toText(text.replaceAll("\r\n", "\n").replaceAll("\n", view.state.lineBreak));
              view.dispatch({ changes: { from: start, to: end, insert }, selection: { anchor: start + insert.length },
                userEvent: "input.complete" });
            }
          } };
      });
    return options.length ? { from: word?.from ?? context.pos, options } : null;
  };
  source.lsp = true;
  return [
    EditorState.languageData.of(() => [{ autocomplete: source }]),
    hoverTooltip(async (view, offset) => {
      const result = await query("hover", offset, view).catch(() => null);
      const items = Array.isArray(result?.contents) ? result.contents : [result?.contents];
      const text = items.map((item) => typeof item === "string" ? item : item?.value || "").filter(Boolean).join("\n\n").slice(0, 12_000);
      if (!text) return null;
      return { pos: offset, above: true, create() {
        const dom = document.createElement("pre");
        dom.className = "lsp-hover";
        dom.textContent = text;
        return { dom };
      } };
    }),
  ];
}

export function setLineWrap(view, enabled) {
  view.dispatch({ effects: lineWrap.reconfigure(enabled ? EditorView.lineWrapping : []) });
}

const theme = EditorView.theme({
  "&": { color: "#dbe6e5", backgroundColor: "#14191b", fontSize: "13px" },
  ".cm-scroller": { fontFamily: "Consolas, monospace", lineHeight: "1.6" },
  ".cm-gutters": { backgroundColor: "#171d1f", color: "#829698", border: "none" },
  ".cm-activeLine": { backgroundColor: "#20282b" },
  ".cm-activeLineGutter": { backgroundColor: "#263134" },
  ".cm-cursor": { borderLeftColor: "#9de6db" },
  ".cm-panels, .cm-tooltip": { color: "#e5f0f0", backgroundColor: "#242d30", borderColor: "#556b70" },
  ".cm-panel": { padding: "4px 8px" },
  ".cm-panel .cm-textfield, .cm-panel .cm-button": { color: "#e5f0f0", background: "#1b2427", border: "1px solid #657b80" },
  ".cm-panel [name=close]": { color: "#e5f0f0" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "#39565b", color: "#f0fafa" },
  "&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket": { color: "#effcfa", outline: "1px solid #9de6db" },
  "&.cm-focused .cm-nonmatchingBracket": { outlineColor: "#f3a6a2" },
  "&.cm-focused": { outline: "none" },
}, { dark: true });

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.definitionKeyword], color: "#d9baff" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape], color: "#b8d9a7" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#f5c78f" },
  { tag: [tags.comment, tags.docComment], color: "#92aaab", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "#f0d6a4" },
  { tag: [tags.variableName, tags.name], color: "#dbe6e5" },
  { tag: [tags.propertyName, tags.tagName, tags.attributeName], color: "#adcbf3" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName)], color: "#97ded6" },
  { tag: [tags.operator, tags.punctuation], color: "#c1cdd3" },
  { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6], color: "#a9e3df", fontWeight: "bold" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: [tags.link, tags.url], color: "#adcbf3", textDecoration: "underline" },
  { tag: tags.invalid, color: "#f5a6a1" },
]);

const labels = EditorState.phrases.of({
  Find: "Rechercher", Replace: "Remplacer", next: "Suivant", previous: "Précédent",
  all: "Tous", replace: "Remplacer", "replace all": "Tout remplacer",
  "match case": "Respecter la casse", "by word": "Mot entier", regexp: "Expression régulière",
  close: "Fermer", "Go to line": "Aller à la ligne", go: "Aller", "No diagnostics": "Aucun diagnostic",
});

const diagnosticLanguages = new Set(["javascript", "typescript", "python", "rust", "go", "json"]);
function fallbackCompletion(context) {
  const sources = context.state.languageDataAt("autocomplete", context.pos);
  return sources.some((source) => source !== fallbackCompletion && !source.lsp) ? null : completeAnyWord(context);
}

const syntaxDiagnostics = [
  linter(({ state }) => {
    const external = state.field(lspDiagnostics);
    if (state.doc.length > 128 * 1024) return external;
    const tree = ensureSyntaxTree(state, state.doc.length, 8);
    if (!tree) return external;
    const diagnostics = [];
    tree.iterate({
      enter({ from, to, type }) {
        if (diagnostics.length >= 24) return false;
        if (type.isError) {
          diagnostics.push({
            from, to, severity: "error", source: "Syntaxe",
            message: from === to ? "Élément de syntaxe attendu" : "Syntaxe inattendue",
          });
        }
      },
    });
    return [...diagnostics, ...external];
  }, { delay: 800, needsRefresh: (update) => update.transactions.some((transaction) =>
    transaction.effects.some((effect) => effect.is(setLspDiagnostics))) }),
  lintGutter(),
];

export async function createState(title, text, onUpdate) {
  const language = LanguageDescription.matchFilename(languages, title);
  const syntax = await language?.load().catch(() => null);
  const lineSeparator = text.includes("\r\n") && !text.replaceAll("\r\n", "").includes("\n") ? "\r\n" : "\n";
  const languageName = syntax?.language.name;
  const outline = symbolOutline(languageName);
  const editorKeys = [
    { key: "Mod-g", run: gotoLine, preventDefault: true },
    { key: "Mod-h", run: focusReplace, scope: "editor search-panel", preventDefault: true },
    { key: "Mod-/", run: toggleComment },
    { key: "F12", run: (view) => navigateSymbol(view, "definition") },
    { key: "Mod-F12", run: (view) => navigateSymbol(view, "implementation") },
    { key: "Shift-F12", run: (view) => navigateSymbol(view, "references") },
  ];
  if (outline) editorKeys.push({ key: "Shift-Mod-o", run: outline.open, preventDefault: true });
  return EditorState.create({
    doc: lineSeparator === "\r\n" ? text : text.replaceAll("\r\n", "\n"),
    extensions: [
      EditorState.lineSeparator.of(lineSeparator),
      EditorState.allowMultipleSelections.of(true),
      lineNumbers(), reviewMarkers, gitMarkers, lspConfig.of([]), lspDiagnostics, lineWrap.of([]),
      drawSelection(), highlightActiveLine(), highlightActiveLineGutter(),
      rectangularSelection(), crosshairCursor(), history({ minDepth: 40 }),
      indentOnInput(), bracketMatching(), closeBrackets(), foldGutter(),
      search({ top: true }), highlightSelectionMatches(),
      autocompletion({ maxRenderedOptions: 12 }),
      EditorState.languageData.of(() => [{ autocomplete: fallbackCompletion }]),
      keymap.of([
        ...editorKeys, ...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...foldKeymap,
        ...historyKeymap, ...lintKeymap, ...defaultKeymap, indentWithTab,
      ]),
      theme, labels, syntaxHighlighting(colors), syntax || [],
      outline?.extension || [], editorMenu(outline?.open),
      diagnosticLanguages.has(languageName) || languageFor(title) ? syntaxDiagnostics : [],
      EditorView.updateListener.of(onUpdate),
    ],
  });
}

export function mount(state, parent, { searchProject, semanticNavigation, codeAction, annotate, lsp, wrap } = {}) {
  const editor = new EditorView({ state, parent });
  if (codeAction) codeActionHandlers.set(editor, codeAction);
  if (annotate) reviewHandlers.set(editor, annotate);
  if (searchProject) projectSearchHandlers.set(editor, searchProject);
  if (typeof semanticNavigation === "function") {
    semanticNavigationHandlers.set(editor, semanticNavigation);
  }
  if (lsp || wrap) editor.dispatch({ effects: [lspConfig.reconfigure(lsp ? lspFeatures(lsp) : []),
    lineWrap.reconfigure(wrap ? EditorView.lineWrapping : [])] });
  return editor;
}

export function mountReader(source, parent, annotate, text) {
  const syntax = source.facet(activeLanguage);
  const reader = new EditorView({
    parent,
    state: EditorState.create({
      doc: text === undefined ? source.doc : Text.of(text.split(/\r?\n/)),
      extensions: [
        EditorState.readOnly.of(true), EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: "0", "aria-label": "Fichier à droite, lecture seule" }),
        theme, labels, syntaxHighlighting(colors), syntax?.extension || [],
        lineNumbers(), reviewMarkers, lineWrap.of([]), drawSelection(), highlightActiveLineGutter(),
        search({ top: true }), keymap.of(searchKeymap), editorMenu(undefined, false),
      ],
    }),
  });
  if (annotate) reviewHandlers.set(reader, annotate);
  return reader;
}

export function markReview(editor, notes) {
  const doc = editor.state.doc;
  const lines = new Set(notes.map((note) => reviewLine(doc, note)));
  const ranges = Array.from(lines, (line) => reviewMarker.range(doc.line(line).from));
  editor.dispatch({ effects: setReviewMarkers.of(RangeSet.of(ranges, true)) });
}

export function markGit(editor, info) {
  const doc = editor.state.doc;
  const ranges = [];
  const add = (line, kind) => {
    if (line >= 1 && line <= doc.lines && ranges.length < 4000) ranges.push(diffMarkers[kind].range(doc.line(line).from));
  };
  if (info?.untracked) {
    for (let line = 1; line <= Math.min(doc.lines, 4000); line++) add(line, "added");
  }
  for (const match of (info?.diff || "").matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[2]), count = Number(match[3] ?? 1), removed = Number(match[1] ?? 1);
    if (!count) add(Math.max(1, start), "removed");
    else for (let line = start; line < start + count && ranges.length < 4000; line++) add(line, removed ? "changed" : "added");
  }
  editor.dispatch({ effects: setGitMarkers.of(RangeSet.of(ranges, true)) });
}

export function reveal(editor, line, column) {
  const doc = editor.state.doc;
  const target = doc.line(Math.min(Math.max(1, line), doc.lines));
  const anchor = Math.min(target.from + Math.max(0, column - 1), target.to);
  editor.dispatch({ selection: { anchor }, scrollIntoView: true });
  editor.focus();
}
