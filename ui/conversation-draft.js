import { t } from "./i18n.js";

const prefix = "vslight.conversationDraft:";
const maxEntries = 24;
const maxText = 16_384;
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function reference(file) {
  if (!file || !imageTypes.has(file.type)) return undefined;
  return { name: String(file.name ?? "").slice(0, 160), type: file.type };
}

function read(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key));
    if (!value) return;
    return {
      text: typeof value?.text === "string" ? value.text.slice(0, maxText) : "",
      attachment: reference(value?.attachment),
    };
  } catch { return; }
}

function write(storage, scopedPrefix, key, draft) {
  if (!draft.text && !draft.attachment) {
    storage.removeItem(key);
    return;
  }
  if (draft.text.length > maxText) {
    throw Error(t("Le brouillon dépasse 16 384 caractères.", "The draft exceeds 16,384 characters."));
  }
  if (storage.getItem(key) === null) {
    let count = 0;
    for (let index = 0; index < storage.length; index++) {
      if (storage.key(index)?.startsWith(scopedPrefix)) count++;
    }
    if (count >= maxEntries) {
      throw Error(t("Ce profil a déjà 24 brouillons pour ce dossier.", "This profile already has 24 drafts for this folder."));
    }
  }
  storage.setItem(key, JSON.stringify(draft));
}

export function conversationDraft({ agent, scope, prompt, report, signal, storage }) {
  let binding;
  let attachment;
  let available = false;
  let saved;
  let reported;

  function flush() {
    if (!binding || scope() !== binding.scope) return;
    const draft = { text: prompt.value, attachment };
    const next = JSON.stringify(draft);
    if (next === saved) return;
    try {
      write(storage ?? globalThis.localStorage, binding.prefix, binding.key, draft);
      saved = next;
      reported = undefined;
    } catch (error) {
      if (reported === error.message) return;
      reported = error.message;
      report(Error(t("Brouillon non sauvegardé.", "Draft not saved.") + " " + error.message));
    }
  }

  function missingAttachment() {
    if (binding && scope() === binding.scope && !available) return attachment;
  }

  prompt.addEventListener("input", flush, { signal });
  return {
    flush,
    activate(id, fallback = "") {
      flush();
      const currentScope = scope();
      if (binding && binding.id === id && binding.scope === currentScope) return prompt.value;
      binding = undefined;
      attachment = undefined;
      available = false;
      saved = undefined;
      reported = undefined;
      if (typeof id !== "string" || !id || id.length > 512) return fallback;
      const scopedPrefix = prefix + JSON.stringify(currentScope) + ":";
      const key = scopedPrefix + JSON.stringify([agent, id]);
      let draft;
      try { draft = read(storage ?? globalThis.localStorage, key); }
      catch { /* The composer still owns the in-memory draft. */ }
      const restored = draft ?? { text: fallback };
      binding = { id, scope: currentScope, prefix: scopedPrefix, key };
      attachment = restored.attachment;
      saved = draft ? JSON.stringify(draft) : undefined;
      return restored.text;
    },
    attach(file) {
      if (!binding || scope() !== binding.scope) return;
      attachment = reference(file);
      available = Boolean(attachment);
      flush();
    },
    clearAttachment() {
      if (!binding || scope() !== binding.scope) return;
      attachment = undefined;
      available = false;
      flush();
    },
    missingAttachment,
    canSend(image) {
      if (!binding || scope() !== binding.scope || !attachment || (available && image)) return true;
      report(Error(t("Rattache ou retire l’image du brouillon avant l’envoi.",
        "Reattach or remove the draft image before sending.")));
      return false;
    },
  };
}
