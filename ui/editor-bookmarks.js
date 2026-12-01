import { RangeSet, StateEffect, StateField } from "@codemirror/state";
import { EditorView, GutterMarker, gutter, keymap } from "@codemirror/view";

class Bookmark extends GutterMarker {
  toDOM() {
    const mark = document.createElement("span");
    mark.textContent = "◆";
    return mark;
  }
}

const changed = StateEffect.define();
const marker = new Bookmark();

export function bookmarks(root, name) {
  const key = "vslight.bookmarks:" + JSON.stringify([root, name]);
  let lines = [];
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(stored)) lines = stored.filter(Number.isSafeInteger).slice(0, 100);
  } catch {}
  const anchors = StateField.define({
    create(state) {
      return lines.filter((line) => line > 0 && line <= state.doc.lines).map((line) => state.doc.line(line).from);
    },
    update(value, tr) {
      return tr.effects.find((effect) => effect.is(changed))?.value ??
        (tr.docChanged && value.length ? value.map((offset) => tr.changes.mapPos(offset, 1)) : value);
    },
  });
  function toggle(view, offset) {
    const position = view.state.doc.lineAt(offset).from;
    const marks = view.state.field(anchors).map((value) => view.state.doc.lineAt(value).from);
    const next = marks.includes(position) ? marks.filter((value) => value !== position) : [...marks, position].slice(-100);
    view.dispatch({ effects: changed.of(next) });
    return true;
  }
  function jump(view, direction) {
    const positions = [...new Set(view.state.field(anchors).map((value) => view.state.doc.lineAt(value).from))]
      .sort((a, b) => direction * (a - b));
    if (!positions.length) return false;
    const head = view.state.doc.lineAt(view.state.selection.main.head).from;
    const anchor = positions.find((value) => direction * (value - head) > 0) ?? positions[0];
    view.dispatch({ selection: { anchor }, scrollIntoView: true });
    return true;
  }
  return [
    anchors,
    gutter({ class: "cm-bookmark-gutter",
      markers(view) {
        return RangeSet.of([...new Set(view.state.field(anchors).map((value) => view.state.doc.lineAt(value).from))]
          .map((position) => marker.range(position)), true);
      },
      domEventHandlers: { click: (view, line) => toggle(view, line.from) },
    }),
    keymap.of([
      { key: "Mod-F2", run: (view) => jump(view, 1) },
      { key: "Mod-Shift-F2", run: (view) => jump(view, -1) },
      { key: "Mod-Alt-F2", run: (view) => toggle(view, view.state.selection.main.head) },
    ]),
    EditorView.updateListener.of((update) => {
      const offsets = update.state.field(anchors);
      if (offsets === update.startState.field(anchors)) return;
      const next = [...new Set(offsets.map((offset) => update.state.doc.lineAt(offset).number))];
      try { if (next.length) localStorage.setItem(key, JSON.stringify(next)); else localStorage.removeItem(key); } catch {}
    }),
  ];
}
