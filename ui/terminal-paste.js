import { button, element } from "./dom.js";
import { t } from "./i18n.js";

export function editTerminalPaste(text, willRun) {
  if (document.querySelector(".terminal-paste[open]")) return Promise.resolve(null);
  const dialog = element("dialog", "", "result-dialog terminal-paste");
  const title = element("strong", t("Modifier avant de coller"));
  title.id = "terminal-paste-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const form = element("form");
  const input = element("textarea");
  input.ariaLabel = t("Texte à coller dans le terminal");
  input.spellcheck = false;
  input.value = text;
  const notice = element("p", t("Le shell peut exécuter le bloc dès son envoi."));
  const actions = element("div", "", "terminal-paste-actions");
  const submit = element("button", "", "primary");
  submit.type = "submit";
  actions.append(button(t("Annuler"), () => dialog.close()), submit);
  form.append(title, input, notice, actions);
  dialog.append(form);
  let edited = null;
  input.oninput = () => {
    const execution = willRun(input.value);
    submit.textContent = t(execution ? "Exécuter le bloc" : "Coller");
    submit.disabled = !input.value;
    notice.hidden = !execution;
  };
  input.oninput();
  form.onsubmit = (event) => {
    event.preventDefault();
    edited = input.value;
    dialog.close();
  };
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => { dialog.remove(); resolve(edited); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
    input.setSelectionRange(0, 0);
  });
}
