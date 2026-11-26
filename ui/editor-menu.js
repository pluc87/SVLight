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
    button.title = "Actions IA (Ctrl+.)";
    button.setAttribute("aria-label", "Actions IA");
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

function actionSnapshot(state) {
  let { from, to } = state.selection.main;
  if (from === to) {
    const line = state.doc.lineAt(from);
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
  ".cm-vslight-menu": {
    position: "fixed", zIndex: "50", margin: 0, padding: "4px", minWidth: "182px",
    background: "#242d30", color: "#e5f0f0", border: "1px solid #556b70",
    borderRadius: "7px", boxShadow: "0 8px 24px #0008", maxHeight: "calc(100vh - 4px)",
    overflowY: "auto", boxSizing: "border-box",
  },
  ".cm-vslight-menu button": {
    display: "block", textAlign: "left", width: "100%", border: 0, padding: "4px 8px",
    color: "inherit", background: "transparent", borderRadius: "4px",
  },
  ".cm-vslight-menu button:focus, .cm-vslight-menu button:not(:disabled):hover": {
    outline: "none", background: "#39565b", color: "#f0fafa",
  },
  ".cm-vslight-menu button:disabled": { color: "#8ca2a5", opacity: ".62", cursor: "default" },
  ".cm-vslight-menu kbd": { float: "right", marginLeft: "12px", color: "#a8c0c4", font: "inherit" },
  ".cm-vslight-menu [role=separator]": { borderTop: "1px solid #475c61", margin: "4px" },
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
      actionMenus.set(view, this);
    }

    close(focus = false) {
      this.events?.abort();
      this.menu?.remove();
      this.menu = null;
      if (focus) this.view.focus();
    }

    destroy() {
      actionMenus.delete(this.view);
      this.close();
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
        const shortcut = { copy: "Ctrl+C", cut: "Ctrl+X", paste: "Ctrl+V" }[action];
        this.announce(`Presse-papiers indisponible depuis le menu. Utilise ${shortcut}.`);
      }
    }

    open(x, y, pointedOffset) {
      this.close();
      const { view } = this;
      const { state } = view;
      const doc = view.dom.ownerDocument;
      const win = doc.defaultView;
      const selection = state.selection.ranges.some((range) => !range.empty);
      const line = state.doc.lineAt(state.selection.main.head);
      let isFolded = false;
      foldedRanges(state).between(line.from, line.to, () => { isFolded = true; });
      const canFold = isFolded || foldable(state, line.from, line.to);
      const canComment = !state.readOnly && state.languageDataAt("commentTokens", line.from).length > 0;
      const clipboard = win.navigator.clipboard;
      const entries = [
        ...(semanticNavigationHandlers.has(view) ? [
          ["Aller à la définition", () => navigateSymbol(view, "definition", pointedOffset), true, "F12"],
          ["Aller à la définition du type", () => navigateSymbol(view, "typeDefinition", pointedOffset), true],
          ["Aller aux implémentations", () => navigateSymbol(view, "implementation", pointedOffset), true, "Ctrl+F12"],
          ["Rechercher les références", () => navigateSymbol(view, "references", pointedOffset), true, "Maj+F12"],
          null,
        ] : []),
        ["Couper", () => this.clipboard("cut"), selection && !state.readOnly && clipboard?.writeText],
        ["Copier", () => this.clipboard("copy"), selection && clipboard?.writeText],
        ["Coller", () => this.clipboard("paste"), !state.readOnly && clipboard?.readText],
        ["Tout sélectionner", selectAll, state.doc.length > 0],
        null,
        ["Annuler", undo, !state.readOnly && undoDepth(state) > 0],
        ["Rétablir", redo, !state.readOnly && redoDepth(state) > 0],
        ["Commenter / décommenter", toggleComment, canComment],
        ...(reviewHandlers.has(view) ? [["Ajouter une note de revue…",
          () => reviewHandlers.get(view)(state, pointedOffset), true]] : []),
        [isFolded ? "Déplier le bloc" : "Replier le bloc", toggleFold, canFold],
        null,
        ["Rechercher", openSearchPanel, true],
        ["Remplacer", focusReplace, !state.readOnly],
        ["Aller à la ligne", gotoLine, true],
        ["Symboles du fichier", showSymbols, Boolean(showSymbols)],
      ];
      if (codeActionHandlers.has(view)) entries.push(["Actions IA…", () => this.openActions(x, y), true, "Ctrl+."]);
      const searchProject = projectSearchHandlers.get(view);
      if (searchProject) {
        entries.push(["Rechercher dans le projet", () => {
          const { from, to } = view.state.selection.main;
          searchProject(view.state.sliceDoc(from, to));
        }, true]);
      }
      this.showMenu(x, y, entries, "Actions de l’éditeur");
    }

    openActions(x, y) {
      const run = codeActionHandlers.get(this.view);
      const context = actionSnapshot(this.view.state);
      if (!run || !context.text.trim()) {
        this.announce("Sélectionne du code ou place le curseur sur une ligne de code.");
        return false;
      }
      const entries = [
        ["add", "Ajouter au chat"],
        ["explain", "Expliquer"],
        ["review", "Relire"],
        null,
        ...(context.diagnostics.length ? [["fix", "Corriger les diagnostics"]] : []),
        ["improve", "Améliorer"],
        ["modify", "Modifier…"],
      ].map((entry) => entry && [entry[1], () => run(entry[0], context), true]);
      this.showMenu(x, y, entries, "Actions IA");
      return true;
    }

    showMenu(x, y, entries, label) {
      this.close();
      const { view } = this;
      const doc = view.dom.ownerDocument;
      const win = doc.defaultView;
      const popup = doc.createElement("div");
      popup.className = "cm-vslight-menu";
      popup.setAttribute("role", "menu");
      popup.setAttribute("aria-label", label);
      const enabled = [];
      for (const entry of entries) {
        if (!entry) {
          const separator = doc.createElement("div");
          separator.setAttribute("role", "separator");
          popup.append(separator);
          continue;
        }
        const [label, command, available, shortcut] = entry;
        const button = doc.createElement("button");
        button.type = "button";
        button.tabIndex = -1;
        button.textContent = label;
        button.disabled = !available;
        button.setAttribute("role", "menuitem");
        if (shortcut) {
          const key = doc.createElement("kbd");
          key.setAttribute("aria-hidden", "true");
          key.textContent = shortcut;
          button.append(key);
        }
        button.onclick = () => { this.close(true); command(view); };
        popup.append(button);
        if (available) enabled.push(button);
      }
      view.dom.append(popup);
      const { width, height } = popup.getBoundingClientRect();
      popup.style.left = Math.max(2, Math.min(x, win.innerWidth - width - 2)) + "px";
      popup.style.top = Math.max(2, Math.min(y, win.innerHeight - height - 2)) + "px";
      this.menu = popup;
      this.events = new AbortController();
      const { signal } = this.events;
      doc.addEventListener("pointerdown", (event) => {
        if (!popup.contains(event.target)) this.close();
      }, { capture: true, signal });
      win.addEventListener("resize", () => this.close(true), { signal });
      win.addEventListener("blur", () => this.close(), { signal });
      popup.addEventListener("keydown", (event) => {
        const active = enabled.indexOf(doc.activeElement);
        if (event.key === "Escape" || event.key === "Tab") this.close(true);
        else if (event.key === "Home") enabled[0].focus();
        else if (event.key === "End") enabled.at(-1).focus();
        else if (event.key === "ArrowDown") enabled[(active + 1) % enabled.length].focus();
        else if (event.key === "ArrowUp") enabled[(active - 1 + enabled.length) % enabled.length].focus();
        else return;
        event.preventDefault();
        event.stopPropagation();
      });
      enabled[0].focus({ preventScroll: true });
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
      if (!quick && event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return false;
      const coords = view.coordsAtPos(view.state.selection.main.head);
      if (!coords) return false;
      if (quick) return view.plugin(menu)?.openActions(coords.left, coords.bottom);
      view.plugin(menu)?.open(coords.left, coords.bottom);
      return true;
    },
  })];
}
