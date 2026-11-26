import { StateEffect, StateField } from "@codemirror/state";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorView, getPanel, showPanel } from "@codemirror/view";

const js = {
  ClassDeclaration: ["VariableDefinition", "Classe"],
  EnumDeclaration: ["TypeDefinition", "Énumération"],
  FunctionDeclaration: ["VariableDefinition", "Fonction"],
  InterfaceDeclaration: ["TypeDefinition", "Interface"],
  MethodDeclaration: ["PropertyDefinition", "Méthode"],
  TypeAliasDeclaration: ["TypeDefinition", "Type"],
  VariableDeclaration: ["VariableDefinition", "Variable"],
};

const profiles = {
  javascript: js,
  typescript: js,
  python: {
    ClassDefinition: ["VariableName", "Classe"],
    FunctionDefinition: ["VariableName", "Fonction"],
  },
  rust: {
    ConstItem: ["BoundIdentifier", "Constante"],
    EnumItem: ["TypeIdentifier", "Énumération"],
    FunctionItem: ["BoundIdentifier", "Fonction"],
    ModItem: ["BoundIdentifier", "Module"],
    StaticItem: ["BoundIdentifier", "Statique"],
    StructItem: ["TypeIdentifier", "Structure"],
    TraitItem: ["TypeIdentifier", "Trait"],
    TypeItem: ["TypeIdentifier", "Type"],
  },
  go: {
    ConstSpec: ["DefName", "Constante"],
    FunctionDecl: ["DefName", "Fonction"],
    MethodDecl: ["FieldName", "Méthode"],
    TypeSpec: ["DefName", "Type"],
    VarSpec: ["DefName", "Variable"],
  },
};

const openOutline = StateEffect.define();
const scanLimit = 256 * 1024;
const resultLimit = 80;
const outlineTheme = EditorView.theme({
  ".cm-vslight-symbols": { padding: "6px 8px" },
  ".cm-vslight-symbols input": { width: "100%", boxSizing: "border-box", color: "#e5f0f0" },
  ".cm-vslight-symbols-list": { maxHeight: "min(24vh, 180px)", overflow: "auto", marginTop: "4px" },
  ".cm-vslight-symbols button": { display: "block", width: "100%", padding: "4px 6px", textAlign: "left" },
  ".cm-vslight-symbols button:focus, .cm-vslight-symbols button:hover": { background: "#344b50" },
  ".cm-vslight-symbols-kind": { color: "#a8c0c4", float: "right", marginLeft: "8px" },
  ".cm-vslight-symbols-hint": { color: "#a8c0c4", padding: "4px 6px" },
});

export function symbolOutline(language) {
  const profile = profiles[language];
  if (!profile) return null;

  function panel(view) {
    const document = view.dom.ownerDocument;
    const dom = document.createElement("div");
    dom.className = "cm-vslight-symbols";
    const input = document.createElement("input");
    input.type = "search";
    input.placeholder = "Nom d’un symbole";
    input.setAttribute("aria-label", "Filtrer les symboles du fichier");
    const list = document.createElement("div");
    list.className = "cm-vslight-symbols-list";
    dom.append(input, list);

    let symbols = [];
    let partial = false;
    function scan() {
      const { state } = view;
      const to = Math.min(state.doc.length, scanLimit);
      const fullTree = ensureSyntaxTree(state, to, 20);
      partial = !fullTree || to < state.doc.length;
      symbols = [];
      (fullTree || syntaxTree(state)).iterate({
        to,
        enter(node) {
          const declaration = Object.hasOwn(profile, node.name) && profile[node.name];
          if (!declaration) return;
          const [nameNode, kind] = declaration;
          for (const { from, to } of node.node.getChildren(nameNode)) {
            symbols.push({ name: state.sliceDoc(from, to), kind, from });
          }
        },
      });
    }
    function dismiss() {
      view.dispatch({ effects: openOutline.of(false) });
      view.focus();
    }
    function render() {
      list.replaceChildren();
      const query = input.value.trim().toLocaleLowerCase();
      let matches = symbols;
      if (query) {
        const exact = [];
        const partialMatches = [];
        for (const symbol of symbols) {
          const name = symbol.name.toLocaleLowerCase();
          if (name === query) exact.push(symbol);
          else if (name.includes(query)) partialMatches.push(symbol);
        }
        matches = exact.concat(partialMatches);
      }
      for (const { name, kind, from } of matches.slice(0, resultLimit)) {
        const button = document.createElement("button");
        button.type = "button";
        const hint = document.createElement("span");
        hint.className = "cm-vslight-symbols-kind";
        hint.textContent = `${kind} · ${view.state.doc.lineAt(from).number}`;
        button.append(name, hint);
        button.onclick = () => {
          view.dispatch({ selection: { anchor: from }, scrollIntoView: true, effects: openOutline.of(false) });
          view.focus();
        };
        list.append(button);
      }
      if (!matches.length || partial || matches.length > resultLimit) {
        const hint = document.createElement("div");
        hint.className = "cm-vslight-symbols-hint";
        hint.textContent = !matches.length ? "Aucun symbole trouvé"
          : partial ? "Analyse partielle du fichier" : "Affine le filtre pour voir les autres symboles";
        list.append(hint);
      }
    }
    input.oninput = render;
    dom.onkeydown = (event) => {
      const buttons = Array.from(list.querySelectorAll("button"));
      const active = buttons.indexOf(document.activeElement);
      if (event.key === "Escape") dismiss();
      else if (event.key === "Enter" && event.target === input) buttons[0]?.click();
      else if (event.key === "ArrowDown") buttons[Math.min(buttons.length - 1, active + 1)]?.focus();
      else if (event.key === "ArrowUp") (buttons[active - 1] || input).focus();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    scan();
    render();
    return {
      dom, top: true,
      mount: () => input.focus(),
      update(update) {
        if (update.docChanged) {
          scan();
          render();
        }
      },
    };
  }

  const field = StateField.define({
    create: () => false,
    update: (open, transaction) => {
      for (const effect of transaction.effects) if (effect.is(openOutline)) open = effect.value;
      return open;
    },
    provide: (field) => showPanel.from(field, (open) => open ? panel : null),
  });
  return {
    extension: [field, outlineTheme],
    open(view) {
      const active = getPanel(view, panel);
      if (active) active.dom.querySelector("input").focus();
      else view.dispatch({ effects: openOutline.of(true) });
      return true;
    },
  };
}
