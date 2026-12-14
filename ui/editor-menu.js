import { actionPopover, isContextKey } from "./action-popover.js";
import { configuredShortcut, menuShortcut, redoShortcut, workspaceMenuTrusted } from "./context-menus.js";
import { t } from "./i18n.js";
import { redo, redoDepth, selectAll, toggleComment, undo, undoDepth } from "@codemirror/commands";
import { foldable, foldedRanges, toggleFold } from "@codemirror/language";
import { gotoLine, openSearchPanel } from "@codemirror/search";
import { EditorView, GutterMarker, lineNumberMarkers, ViewPlugin } from "@codemirror/view";
import { RangeSet } from "@codemirror/state";
import { forEachDiagnostic } from "@codemirror/lint";

export const projectSearchHandlers = new WeakMap();
export const semanticNavigationHandlers = new WeakMap();
export const codeActionHandlers = new WeakMap();
export const reviewHandlers = new WeakMap();
const actionMenus = new WeakMap();

class ActionBulb extends GutterMarker {
  toDOM(view) {
    const button = view.dom.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "cm-action-bulb";
    button.title = t("Actions IA") + " (" + menuShortcut("Mod-.") + ")";
    button.setAttribute("aria-label", t("Actions IA"));
    button.textContent = "💡";
    button.onmousedown = (event) => event.preventDefault();
    button.onclick = () => {
      const rect = button.getBoundingClientRect();
      actionMenus.get(view)?.openActions(rect.right, rect.bottom);
    };
    return button;
  }
}

const bulb = new ActionBulb();
const actionMarker = lineNumberMarkers.compute(["doc", "selection"], (state) => {
  const { from, to, head } = state.selection.main;
  const line = state.doc.lineAt(head);
  return from !== to || line.text.trim() ? RangeSet.of(bulb.range(line.from)) : RangeSet.empty;
});

function actionSnapshot(state, pointedOffset) {
  let { from, to } = state.selection.main;
  if (from === to) {
    const line = state.doc.lineAt(pointedOffset ?? from);
    ({ from, to } = line);
  }
  const diagnostics = [];
  forEachDiagnostic(state, (diagnostic, start, end) => {
    if (start <= to && end >= from && diagnostics.length < 10) {
      diagnostics.push({ line: state.doc.lineAt(start).number, message: diagnostic.message });
    }
  });
  const end = to > from && state.doc.lineAt(to).from === to ? to - 1 : to;
  return { from, to, doc: state.doc, text: state.doc.sliceString(from, to),
    firstLine: state.doc.lineAt(from).number, lastLine: state.doc.lineAt(end).number, diagnostics };
}

export function navigateSymbol(view, action, offset = view.state.selection.main.head) {
  const navigate = semanticNavigationHandlers.get(view);
  if (!navigate) return false;
  navigate(action, offset, view.state.doc.toString());
  return true;
}

export function focusReplace(view) {
  openSearchPanel(view);
  view.dom.querySelector(".cm-search [name=replace]")?.focus();
  return true;
}

const menuTheme = EditorView.theme({
  ".cm-action-bulb": { border: 0, padding: 0, background: "transparent", fontSize: "12px", cursor: "pointer" },
  ".cm-vslight-notice": {
    position: "absolute", zIndex: "6", right: "8px", bottom: "8px", maxWidth: "min(400px, 90%)",
    padding: "8px 10px", color: "#f6e9cc", background: "#34302a", border: "1px solid #786a52",
    borderRadius: "6px",
  },
});

export function editorMenu(showSymbols, showActions = true) {
  const menu = ViewPlugin.fromClass(class {
    constructor(view) {
      this.view = view;
      this.menu = actionPopover();
      actionMenus.set(view, this);
    }

    destroy() {
      actionMenus.delete(this.view);
      this.menu.dispose();
      clearTimeout(this.noticeTimer);
      this.notice?.remove();
    }

    announce(message) {
      clearTimeout(this.noticeTimer);
      this.notice?.remove();
      if (!this.view.dom.isConnected) return;
      const notice = this.view.dom.ownerDocument.createElement("div");
      notice.className = "cm-vslight-notice";
      notice.setAttribute("role", "status");
      notice.textContent = message;
      this.view.dom.append(notice);
      this.notice = notice;
      this.noticeTimer = setTimeout(() => notice.remove(), 4500);
    }

    async clipboard(action) {
      const { view } = this;
      const state = view.state;
      const clipboard = view.dom.ownerDocument.defaultView.navigator.clipboard;
      try {
        let text;
        if (action === "paste") {
          text = await clipboard.readText();
        } else {
          text = "";
          const selected = state.selection.ranges
            .filter((range) => !range.empty)
            .map(({ from, to }) => state.sliceDoc(from, to));
          await clipboard.writeText(selected.join(state.lineBreak));
        }
        if (action !== "copy" && view.dom.isConnected &&
            view.state.doc === state.doc && view.state.selection.eq(state.selection) && !view.state.readOnly) {
          view.dispatch(view.state.replaceSelection(text), { userEvent: action === "cut" ? "delete.cut" : "input.paste" });
        }
      } catch {
        const binding = menuShortcut({ copy: "Mod-c", cut: "Mod-x", paste: "Mod-v" }[action]);
        this.announce(t("Presse-papiers indisponible depuis le menu. Utilise", "Clipboard unavailable from the menu. Use") + " " + binding + ".");
      }
    }

    open(x, y, pointedOffset) {
      const { view } = this;
      const { state } = view;
      const selection = state.selection.ranges.some((range) => !range.empty);
      const line = state.doc.lineAt(pointedOffset ?? state.selection.main.head);
      let isFolded = false;
      foldedRanges(state).between(line.from, line.to, () => { isFolded = true; });
      const canFold = isFolded || foldable(state, line.from, line.to);
      const canComment = !state.readOnly && state.languageDataAt("commentTokens", line.from).length > 0;
      const clipboard = view.dom.ownerDocument.defaultView.navigator.clipboard;
      const navigate = (action) => () => navigateSymbol(view, action, pointedOffset);
      const searchProject = projectSearchHandlers.get(view);
      const ai = this.actionEntries(pointedOffset);
      const entries = [
        [t("Copier"), () => this.clipboard("copy"), selection && clipboard?.writeText, menuShortcut("Mod-c")],
        [t("Couper"), () => this.clipboard("cut"), selection && !state.readOnly && clipboard?.writeText, menuShortcut("Mod-x")],
        [t("Coller"), () => this.clipboard("paste"), !state.readOnly && clipboard?.readText, menuShortcut("Mod-v")],
        null,
        ...(semanticNavigationHandlers.has(view) ? [
          [t("Aller à la définition"), navigate("definition"), true, configuredShortcut("definition")],
          [t("Rechercher les références"), navigate("references"), true, configuredShortcut("references")],
        ] : []),
        ...(reviewHandlers.has(view) ? [[t("Ajouter une note de revue…"),
          () => reviewHandlers.get(view)(state, pointedOffset), true]] : []),
        ...(ai.length ? [[t("Actions IA"), ai, true, menuShortcut("Mod-.")]] : []),
        [t("Autres actions", "More actions"), [
          [t("Tout sélectionner"), selectAll, state.doc.length > 0, menuShortcut("Mod-a")],
          [t("Annuler", "Undo"), undo, !state.readOnly && undoDepth(state) > 0, menuShortcut("Mod-z")],
          [t("Rétablir"), redo, !state.readOnly && redoDepth(state) > 0, redoShortcut()],
          [t("Commenter / décommenter"), toggleComment, canComment, configuredShortcut("lineComment")],
          [t(isFolded ? "Déplier le bloc" : "Replier le bloc"), toggleFold, canFold, configuredShortcut(isFolded ? "unfold" : "fold")],
          null,
          [t("Rechercher"), openSearchPanel, true, configuredShortcut("find")],
          [t("Remplacer"), focusReplace, !state.readOnly, configuredShortcut("replace")],
          [t("Aller à la ligne"), gotoLine, true, configuredShortcut("gotoLine")],
          [t("Symboles du fichier"), showSymbols, Boolean(showSymbols), configuredShortcut("symbols")],
          ...(semanticNavigationHandlers.has(view) ? [
            [t("Aller à la définition du type"), navigate("typeDefinition"), true],
            [t("Aller aux implémentations"), navigate("implementation"), true, configuredShortcut("implementation")],
          ] : []),
          ...(searchProject ? [[t("Rechercher dans le projet"), () => searchProject(state.sliceDoc(
            state.selection.main.from, state.selection.main.to)), true, configuredShortcut("search")]] : []),
        ], true],
      ];
      this.showMenu(x, y, entries, t("Actions de l’éditeur"));
    }

    actionEntries(pointedOffset) {
      const run = codeActionHandlers.get(this.view);
      if (!run || !workspaceMenuTrusted()) return [];
      const context = actionSnapshot(this.view.state, pointedOffset);
      if (!context.text.trim()) return [];
      return [
        ["add", "Ajouter au chat"],
        ["explain", "Expliquer"],
        ["review", "Relire"],
        null,
        ...(context.diagnostics.length ? [["fix", "Corriger les diagnostics"]] : []),
        ["improve", "Améliorer"],
        ["modify", "Modifier…"],
      ].map((entry) => entry && [t(entry[1]), () => {
        if (workspaceMenuTrusted()) run(entry[0], context);
      }, true]);
    }

    openActions(x, y) {
      const entries = this.actionEntries();
      if (!entries.length) {
        if (workspaceMenuTrusted() && codeActionHandlers.has(this.view)) {
          this.announce(t("Sélectionne du code ou place le curseur sur une ligne de code.",
            "Select some code or place the cursor on a line of code."));
        }
        return false;
      }
      this.showMenu(x, y, entries, t("Actions IA"));
      return true;
    }

    showMenu(x, y, entries, label) {
      const { view } = this;
      const actions = (items) => items.map((entry) => {
        if (!entry) return null;
        const [text, command, enabled, shortcut] = entry;
        return [text, Array.isArray(command) ? actions(command) : () => command(view), Boolean(enabled), false, shortcut];
      });
      this.menu.open(view.contentDOM, label, actions(entries), { clientX: x, clientY: y, button: 2 },
        { focus: () => { if (view.dom.isConnected) view.focus(); } });
    }
  }, {
    eventHandlers: {
      contextmenu(event, view) {
        if (!event.target.closest(".cm-content, .cm-gutters")) return false;
        let pos = null;
        const gutter = event.target.closest(".cm-gutters");
        if (gutter) {
          pos = view.lineBlockAtHeight(event.clientY - view.documentTop).from;
        } else {
          pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
          if (pos !== null && !view.state.selection.ranges.some(({ from, to }) => from <= pos && pos <= to)) {
            view.dispatch({ selection: { anchor: pos } });
          }
        }
        this.open(event.clientX, event.clientY, pos ?? undefined);
        return true;
      },
    },
  });
  return [menu, menuTheme, showActions ? actionMarker : [], EditorView.domEventHandlers({
    keydown(event, view) {
      const quick = (event.ctrlKey || event.metaKey) && event.key === ".";
      if (event.defaultPrevented || (!quick && !isContextKey(event))) return false;
      if (event.target !== view.contentDOM) return false;
      const coords = view.coordsAtPos(view.state.selection.main.head) || view.contentDOM.getBoundingClientRect();
      if (quick) return view.plugin(menu)?.openActions(coords.left, coords.bottom);
      view.plugin(menu)?.open(coords.left, coords.bottom);
      return true;
    },
  })];
}
