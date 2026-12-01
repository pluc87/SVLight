import { EditorView, ViewPlugin } from "@codemirror/view";

export const minimap = ViewPlugin.fromClass(class {
  constructor(view) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "editor-minimap";
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.width = 120;
    this.canvas.onpointerdown = (event) => {
      const bounds = this.canvas.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(0.9999, (event.clientY - bounds.top) / bounds.height));
      const line = view.state.doc.line(Math.floor(fraction * view.state.doc.lines) + 1);
      view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
      view.focus();
    };
    view.dom.append(this.canvas);
    this.schedule(view);
  }

  update(update) {
    if (update.docChanged || update.viewportChanged || update.geometryChanged) this.schedule(update.view);
  }

  schedule(view) {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      const canvas = this.canvas;
      const height = Math.min(800, canvas.clientHeight);
      if (!height) return;
      if (canvas.height !== height) canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) return;
      const doc = view.state.doc;
      const ratio = doc.lines / height;
      context.clearRect(0, 0, 120, height);
      context.fillStyle = "rgba(132,155,156,.5)";
      const stride = Math.max(1, Math.ceil(ratio));
      for (let number = 1; number <= doc.lines; number += stride) {
        const line = doc.line(number);
        const text = doc.sliceString(line.from, Math.min(line.to, line.from + 200));
        const indent = text.length - text.trimStart().length;
        if (indent === text.length) continue;
        context.fillRect(Math.min(indent, 40), Math.floor((number - 1) / ratio), Math.min(80, (text.length - indent) * 1.4), 1);
      }
      context.fillStyle = "rgba(108,173,167,.3)";
      const from = (doc.lineAt(view.viewport.from).number - 1) / ratio;
      const to = doc.lineAt(view.viewport.to).number / ratio;
      context.fillRect(0, from, 120, Math.max(3, to - from));
    });
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.canvas.remove();
  }
});
