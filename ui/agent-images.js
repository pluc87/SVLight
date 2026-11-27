import { button, element, report } from "./dom.js";
import { t } from "./i18n.js";

export function agentImages({ prompt, scope, available, previewImage }) {
  const attachment = element("div", "", "agent-image");
  const thumbnail = element("img");
  thumbnail.alt = t("Image jointe");
  const remove = button("×", () => clear(), "outline", t("Retirer l’image"));
  attachment.append(thumbnail, remove);
  attachment.hidden = true;
  let data, owner, revision = 0;

  function update() {
    const active = Boolean(data && owner === scope());
    attachment.hidden = !active;
    prompt.required = !active || !available();
  }

  function clear(expected) {
    if (expected && data !== expected) return;
    revision++;
    data = undefined;
    thumbnail.removeAttribute("src");
    update();
  }

  prompt.addEventListener("paste", (event) => {
    const file = [...(event.clipboardData?.files || [])].find(({ type }) => /^image\/(png|jpeg|gif|webp)$/.test(type));
    if (!file) return;
    event.preventDefault();
    if (file.size > 3 * 1024 * 1024) { report(Error(t("Cette image dépasse 3 Mio."))); return; }
    const thread = scope();
    const ticket = ++revision;
    const reader = new FileReader();
    reader.onerror = () => report(reader.error);
    reader.onload = () => {
      if (revision !== ticket || scope() !== thread) return;
      if (!available()) { previewImage?.(reader.result); return; }
      owner = thread;
      data = reader.result;
      thumbnail.src = data;
      if (!attachment.isConnected) prompt.before(attachment);
      update();
    };
    reader.readAsDataURL(file);
  });

  return { data: () => owner === scope() ? data : undefined, clear, update };
}
