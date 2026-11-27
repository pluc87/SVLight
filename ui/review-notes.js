import { $, button, confirmAction } from "./dom.js";
import { t } from "./i18n.js";
const excerptWidth = 240;
const excerptLimit = 14;

function excerptLine(text) {
  return text.length > excerptWidth ? text.slice(0, excerptWidth) + "…" : text;
}

export function reviewSnapshot(state, pointedOffset) {
  const selection = state.selection.main;
  const { from, to } = pointedOffset == null || (selection.from <= pointedOffset && pointedOffset <= selection.to)
    ? selection : { from: pointedOffset, to: pointedOffset };
  const doc = state.doc;
  const first = doc.lineAt(from);
  const last = doc.lineAt(to > from && doc.lineAt(to).from === to ? to - 1 : to).number;
  const start = Math.max(1, first.number - 2);
  const end = Math.min(doc.lines, last + 2);
  const context = [];
  const add = (line) => {
    const marked = line >= first.number && line <= last;
    context.push((marked ? "> " : "  ") + line + " | " + excerptLine(doc.line(line).text));
  };
  if (end - start + 1 <= excerptLimit) {
    for (let line = start; line <= end; line++) add(line);
  } else {
    for (let line = start; line < start + 8; line++) add(line);
    context.push("  …");
    for (let line = end - 4; line <= end; line++) add(line);
  }
  return { first: first.number, last, anchor: first.text.slice(0, excerptWidth), context: context.join("\n") };
}

export function reviewLine(doc, note) {
  const line = Math.min(doc.lines, note.first);
  const matches = (index) => doc.line(index).text.slice(0, excerptWidth) === note.anchor;
  if (!note.anchor.trim() || matches(line)) return line;
  let found;
  for (let index = Math.max(1, line - 80); index <= Math.min(doc.lines, line + 80); index++) {
    if (!matches(index)) continue;
    if (found) return line;
    found = index;
  }
  return found || line;
}

const position = (note) => note.name + ":" + note.first + (note.last === note.first ? "" : "–" + note.last);
const reviewDate = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short" });
const linkLabel = (text) => text.replace(/[\\`*_[\]<>]/g, "\\$&");

function markdownReport(notes, date) {
  const sections = notes.map((note, index) => {
    const path = note.name.split("/").map(encodeURIComponent).join("/").replace(/[()]/g,
      (character) => character === "(" ? "%28" : "%29");
    const range = "#L" + note.first + (note.last === note.first ? "" : "-L" + note.last);
    const ticks = Math.max(2, ...Array.from(note.context.matchAll(/`+/g), ([run]) => run.length));
    const fence = "`".repeat(ticks + 1);
    const comment = note.comment.replaceAll("\r\n", "\n").split("\n").map((line) => "> " + line).join("\n");
    return [
      "## " + (index + 1) + ". [" + linkLabel(position(note)) + "](./" + path + range + ")",
      "**Commentaire ou question**\n\n" + comment,
      "**Contexte lors de la revue**\n\n" + fence + "text\n" + note.context + "\n" + fence,
    ].join("\n\n");
  });
  return ["# Revue · " + date, ...sections, ""].join("\n\n");
}

export function reviewNotes({ root, reveal, saveReport, mark, canAnnotate, report, sendReview }) {
  let notes = [];
  let editing;
  let exporting = false;
  const panel = $("review-notes");
  const input = $("review-comment");
  const key = () => "vslight.reviewNotes:" + root();

  function read(storage) {
    const entries = JSON.parse(localStorage.getItem(storage) || "[]");
    if (!Array.isArray(entries)) throw Error("Le carnet de revue est illisible.");
    return entries;
  }

  function render() {
    const toolbar = $("review-toggle");
    toolbar.setAttribute("aria-expanded", String(!panel.hidden));
    $("review-count").textContent = notes.length ? String(notes.length) : "";
    if (panel.hidden) return;
    $("review-export").disabled = !notes.length || exporting;
    $("review-add").disabled = !canAnnotate();
    $("review-form").hidden = !editing;
    const list = $("review-list");
    list.replaceChildren();
    $("review-empty").hidden = Boolean(notes.length || editing);
    for (const note of notes) {
      const row = document.createElement("div");
      row.className = "review-row";
      const link = document.createElement("button");
      link.type = "button";
      link.className = "review-location";
      link.textContent = position(note);
      link.title = position(note);
      link.onclick = () => reveal(note).catch(report);
      const preview = document.createElement("span");
      preview.className = "review-preview";
      preview.textContent = note.comment;
      const change = document.createElement("button");
      change.type = "button";
      change.textContent = "Modifier";
      change.setAttribute("aria-label", "Modifier la note " + position(note));
      change.onclick = () => edit(note);
      row.append(link, preview, change, button("×", () => remove(note), "review-delete",
        t("Supprimer la note", "Delete note") + " · " + position(note)));
      if (note.thread && sendReview) {
        const send = document.createElement("button");
        send.type = "button";
        send.textContent = "Au fil";
        send.title = "Préparer ce commentaire dans le fil de l’agent";
        send.onclick = () => sendReview(note.thread, position(note) + "\n\n" + note.comment + "\n\n" + note.context).catch(report);
        row.append(send);
      }
      list.append(row);
    }
  }

  function load() {
    try { notes = root() ? read(key()) : []; }
    catch (error) { report(error); }
    render();
    mark();
  }

  async function save(change) {
    const storage = key();
    const commit = () => localStorage.setItem(storage, JSON.stringify(change(read(storage))));
    if (navigator.locks) await navigator.locks.request(storage, commit);
    else commit();
    load();
  }

  function edit(note) {
    editing = note;
    panel.hidden = false;
    $("review-form-location").textContent = position(note);
    $("review-delete").hidden = !note.id;
    input.value = note.comment || "";
    render();
    input.focus();
  }

  function close() {
    panel.hidden = true;
    render();
    $("review-toggle").focus();
  }

  $("review-toggle").onclick = () => {
    if (!panel.hidden) close();
    else {
      panel.hidden = false;
      render();
    }
  };
  $("review-close").onclick = close;
  $("review-cancel").onclick = () => { editing = undefined; render(); $("review-add").focus(); };
  $("review-form").onsubmit = async (event) => {
    event.preventDefault();
    if (!editing || !input.value.trim()) return;
    const current = editing;
    const note = { ...current, id: current.id || crypto.randomUUID(), comment: input.value };
    try {
      await save((entries) => {
        if (!current.id) return [...entries, note];
        if (!entries.some(({ id }) => id === current.id)) throw Error("Cette note a été supprimée.");
        return entries.map((entry) => entry.id === note.id ? note : entry);
      });
      if (editing === current) editing = undefined;
      render();
    } catch (error) { report(error); }
  };
  async function remove(note) {
    if (!note?.id || !await confirmAction(t("Supprimer cette note de revue ?", "Delete this review note?"))) return;
    try {
      await save((entries) => entries.filter(({ id }) => id !== note.id));
      if (editing?.id === note.id) editing = undefined;
      render();
    } catch (error) { report(error); }
  }
  $("review-delete").onclick = () => remove(editing);
  $("review-export").onclick = async () => {
    if (!notes.length || exporting) return;
    exporting = true;
    render();
    const date = reviewDate.format(new Date());
    try { await saveReport(date, markdownReport(notes, date)); }
    catch (error) { report(error); }
    finally { exporting = false; render(); }
  };
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });
  window.addEventListener("storage", (event) => {
    if (event.key === key()) load();
  });

  return {
    load, render, annotatePatch: edit,
    annotate(name, state, offset) { edit({ name, ...reviewSnapshot(state, offset) }); },
    forFile(name) { return notes.filter((note) => note.name === name); },
  };
}
