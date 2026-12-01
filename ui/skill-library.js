import { $ } from "./dom.js";
import { t } from "./i18n.js";

export function skillLibrary({ api, agentNames, activeAgent, insert, canInsert }) {
  const dialog = $("skills-library");
  const list = $("skills-list");
  const agents = $("skills-agent");
  const preview = $("skills-text");
  const description = $("skills-description");
  const message = $("skills-message");
  const apply = $("skills-insert");
  let entries = [];
  let opened;
  let revision = 0;

  agents.replaceChildren(...Object.entries(agentNames).filter(([id]) => id !== "zcode")
    .map(([id, name]) => new Option(name, id)));

  async function read() {
    const ticket = ++revision;
    opened = undefined;
    apply.disabled = true;
    preview.textContent = "";
    description.textContent = entries.find(({ id }) => id === list.value)?.description || "";
    if (!list.value) return;
    try {
      const content = await api("skills/read", { id: list.value });
      if (revision !== ticket || !dialog.open) return;
      opened = content;
      preview.textContent = content.text;
      apply.disabled = !canInsert();
    } catch (error) { if (revision === ticket) message.textContent = error.message; }
  }

  async function refresh(select = list.value) {
    entries = await api("skills/list", {});
    if (!dialog.open) return;
    list.replaceChildren(...entries.map(({ id }) => new Option(id, id)));
    if (entries.some(({ id }) => id === select)) list.value = select;
    message.textContent = entries.length ? "" : t("La bibliothèque est vide.", "The library is empty.");
    await read();
  }

  $("skills-open").onclick = async () => {
    if (document.querySelector("dialog[open]")) return;
    $("profiles-menu").open = false;
    const current = activeAgent();
    if ([...agents.options].some(({ value }) => value === current)) agents.value = current;
    dialog.showModal();
    try { await refresh(); } catch (error) { message.textContent = error.message; }
  };
  list.onchange = () => { message.textContent = ""; read(); };
  $("skills-import").onclick = async () => {
    try {
      const result = await api("skills/import", {});
      if (result) await refresh(result.id);
    } catch (error) { message.textContent = error.message; }
  };
  apply.onclick = () => {
    if (!opened || !canInsert()) return;
    dialog.close();
    insert(agents.value, "[" + opened.id + "]\n\n" + opened.text.trim());
  };
}
