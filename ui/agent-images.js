import { button, element, report } from "./dom.js";
import { t } from "./i18n.js";

const formats = /^image\/(png|jpeg|gif|webp)$/;
const recentImages = new Map();

export function sentImage(message, image, preview) {
  const label = "📎 " + t("Image jointe");
  if (typeof image !== "string" || !preview) {
    message.append(element("span", label, "message-attachment"));
    return;
  }
  const id = crypto.randomUUID();
  recentImages.set(id, image);
  if (recentImages.size > 4) recentImages.delete(recentImages.keys().next().value);
  const open = button(label, () => {
    const data = recentImages.get(id);
    if (data) preview(data);
    else report(Error(t("L’aperçu de cette image n’est plus en mémoire.")));
  }, "outline message-attachment");
  message.append(open);
}

export function agentImages({ prompt, scope, supported = () => true, available, previewImage, signal, draft }) {
  const attachment = element("div", "", "agent-image");
  const thumbnail = element("img");
  thumbnail.alt = t("Image jointe");
  const missingLabel = element("span");
  const remove = button("×", () => clear(), "outline", t("Retirer l’image"));
  attachment.append(thumbnail, missingLabel, remove);
  attachment.hidden = true;
  prompt.before(attachment);
  let data, owner, revision = 0;
  const chooser = element("input");
  chooser.type = "file";
  chooser.accept = "image/png,image/jpeg,image/gif,image/webp";
  chooser.hidden = true;
  const pick = button("📎", () => chooser.click(), "icon composer-tool agent-image-picker");
  const composer = prompt.closest("form")?.querySelector(".composer-actions");
  composer?.querySelector('[type="submit"]')?.before(chooser, pick);

  function update() {
    if (data && owner !== scope()) {
      revision++;
      data = undefined;
      thumbnail.removeAttribute("src");
    }
    const active = Boolean(data);
    const missing = draft?.missingAttachment();
    thumbnail.hidden = !active;
    missingLabel.hidden = !missing;
    missingLabel.textContent = missing
      ? [t("Image du brouillon indisponible", "Draft image unavailable"), missing.name].filter(Boolean).join(" · ")
      : "";
    attachment.hidden = !active && !missing;
    prompt.required = !missing && (!active || !available());
    pick.disabled = !available();
    pick.title = pick.ariaLabel = t(supported() ? "Joindre une image" : "Cet agent ne prend pas en charge les images.");
  }

  function clear(expected) {
    if (expected && (data !== expected || owner !== scope())) return;
    revision++;
    data = undefined;
    thumbnail.removeAttribute("src");
    draft?.clearAttachment();
    update();
  }

  function attach(file, fromClipboard = false) {
    if (!file) return;
    if (!formats.test(file.type)) { report(Error(t("Format d’image non pris en charge."))); return; }
    if (!available() && !fromClipboard) return;
    if (file.size > 3 * 1024 * 1024) { report(Error(t("Cette image dépasse 3 Mio."))); return; }
    const thread = scope();
    const ticket = ++revision;
    const reader = new FileReader();
    reader.onerror = () => report(reader.error);
    reader.onload = () => {
      if (revision !== ticket || scope() !== thread || signal?.aborted) return;
      if (!available()) { previewImage?.(reader.result); return; }
      owner = thread;
      data = reader.result;
      thumbnail.src = data;
      draft?.attach(file);
      update();
    };
    reader.readAsDataURL(file);
  }

  chooser.addEventListener("change", () => {
    attach(chooser.files[0]);
    chooser.value = "";
  });
  prompt.addEventListener("paste", (event) => {
    const file = [...(event.clipboardData?.files || [])].find(({ type }) => formats.test(type));
    if (!file) return;
    event.preventDefault();
    attach(file, true);
  });
  document.addEventListener("vslight:languagechange", update, { signal });
  update();

  return {
    data: () => owner === scope() ? data : undefined,
    canSend: (image) => draft?.canSend(image) ?? true,
    clear, update,
  };
}
