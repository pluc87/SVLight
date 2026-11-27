import { RangeSet, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { t } from "./i18n.js";

const enable = StateEffect.define();
const reveal = StateEffect.define();
const empty = { enabled: false, revealed: new Set(), decorations: Decoration.none };

class Mask extends WidgetType {
  constructor(offset) { super(); this.offset = offset; }
  eq(other) { return this.offset === other.offset; }
  toDOM(view) {
    const control = document.createElement("button");
    control.type = "button";
    control.className = "secret-mask";
    control.textContent = "••••••";
    control.title = control.ariaLabel = t("Révéler la zone masquée");
    control.onclick = () => view.dispatch({ effects: reveal.of(this.offset) });
    return control;
  }
}

function decorations(doc, revealed) {
  const found = [];
  let key;
  const hide = (from, to, anchor = from) => {
    if (from < to && !revealed.has(anchor)) found.push(Decoration.replace({ widget: new Mask(anchor) }).range(from, to));
  };
  for (let number = 1; number <= doc.lines && found.length < 1200; number++) {
    const row = doc.line(number);
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(row.text)) key = row.from;
    if (key !== undefined) {
      hide(row.from, row.to, key);
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(row.text)) key = undefined;
      continue;
    }
    const assigned = /\b(?:[a-z0-9]+[_-])*?(?:api[_-]?key|access[_-]?token|client[_-]?secret|secret[_-]?key|password)\s*["']?\s*[:=]\s*["']?([^\s"',;#}]{6,})/gi;
    const candidates = [];
    for (const match of row.text.matchAll(assigned)) {
      candidates.push([match.index + match[0].length - match[1].length, match[1].length]);
    }
    for (const match of row.text.matchAll(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{16,})/g)) {
      candidates.push([match.index, match[0].length]);
    }
    candidates.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let end = 0;
    for (const [offset, length] of candidates) {
      if (offset < end || found.length >= 1200) continue;
      end = offset + length;
      hide(row.from + offset, row.from + end);
    }
  }
  return RangeSet.of(found, true);
}

const field = StateField.define({
  create: () => empty,
  update(value, transaction) {
    const setting = transaction.effects.find((effect) => effect.is(enable));
    const explicit = transaction.effects.find((effect) => effect.is(reveal));
    const enabled = setting?.value ?? value.enabled;
    if (!enabled) return empty;
    if (!setting && !explicit && !transaction.docChanged) return value;
    const revealed = transaction.docChanged || setting ? new Set() : new Set(value.revealed);
    if (explicit) revealed.add(explicit.value);
    return { enabled, revealed, decorations: decorations(transaction.newDoc, revealed) };
  },
  provide: (stateField) => EditorView.decorations.from(stateField, (value) => value.decorations),
});

export const secretMask = {
  extension: field,
  set(view, value) {
    if (view.state.field(field).enabled !== value) view.dispatch({ effects: enable.of(value) });
  },
};
