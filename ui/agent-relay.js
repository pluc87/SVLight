import { button, element, status } from "./dom.js";
import { t } from "./i18n.js";
import { formatAgentReply } from "./agent-links.js";
import { relayProblem, splitLinkedReply, workerNames } from "./thread-exchange.js";

const header = "SVLight · échange entre agents · ";

export function relayMessage(text, source) {
  if (!text.startsWith(header)) return;
  const quoted = /^Message cité de (.+) :\r?\n([^\r\n]+)/m.exec(text);
  const decision = /^Décision émise par Luc :\r?\n([^\r\n]+)/m.exec(text);
  const review = /^Avis du relecteur :\r?\n([^\r\n]+)/m.exec(text);
  const question = /^Question d’origine de l’agent :\r?\n([^\r\n]+)/m.exec(text);
  const direct = /^Message direct de l’utilisateur :\r?\n([^\r\n]+)/m.exec(text);
  const sender = source || quoted?.[1];
  const fallback = direct ? "Message de l’utilisateur" : decision ? "Décision de Luc" : review ? "Avis du relecteur" : "Consigne des fils liés";
  const title = sender ? t("Message reçu de") + " " + sender : t(fallback);
  let content = "";
  try { content = JSON.parse(direct?.[1] || quoted?.[2] || decision?.[1] || review?.[1] || "\"\""); } catch { /* Older prompts may use plain text. */ }
  let original;
  try { if (question && decision) original = JSON.parse(question[1]); } catch { /* The full prompt remains available. */ }
  const linked = typeof original === "string" && typeof content === "string" && original && content;
  const body = linked ? t("Question d’origine") + "\n" + original + "\n\n" + t("Réponse de Luc") + "\n" + content :
    typeof content === "string" && content ? content : text;
  const card = details(title, body, "message user relay-message", linked ? content + " · " + original : body);
  if (content) {
    const instructions = element("details", "", "relay-protocol");
    instructions.append(element("summary", t("Consigne complète envoyée à l’agent")), element("pre", text, "relay-content"));
    card.append(instructions);
  }
  return card;
}

function details(title, text, classes, preview = text) {
  if (!text) return element("div", title, classes);
  const brief = preview.replace(/\s+/g, " ").trim();
  const card = element("details", "", classes);
  card.append(element("summary", title + " · " + brief.slice(0, 105) + (brief.length > 105 ? "…" : "")),
    element("pre", text, "relay-content"));
  return card;
}

export async function formatRelayReply(node, text, root, open, replay) {
  const { body, directives, drafts } = splitLinkedReply(text);
  if (!directives.length && !drafts.length) return formatAgentReply(node, text, root, open);
  if (body) await formatAgentReply(node, body, root, open);
  else node.replaceChildren();
  for (const item of [...directives, ...drafts]) {
    const title = item.manual ? t("Relais mal formé, envoi à vérifier") + " · " + item.targets :
      item.withdrawQuestion ? t("Retrait d’une question") : item.close ? t("Fermeture demandée pour") + " " + item.close : item.assignee ? t("Tâche proposée pour") + " " + item.assignee :
      item.worker ? (!item.provider || item.provider === "codex" ? t("Couloir Codex demandé") :
        t("Couloir demandé") + " · " + workerNames[item.provider]) : item.question ? t(item.personal ? "Confirmation personnelle" : "Question soumise") :
      t("Relais demandé vers") + " " + item.targets;
    const problem = item.targets && relayProblem(item.text);
    const card = details(problem ? t(problem) + " · " + item.targets : title,
      item.worker || item.question || item.text, "relay-message outgoing-relay");
    if (problem) card.classList.add("linked-error");
    else if (item.manual) {
      card.open = true;
      const notice = element("p", t("Vérifie le texte et le destinataire avant l’envoi. La directive RELAIS doit commencer sur une nouvelle ligne."));
      card.prepend(notice);
      if (replay) {
        const send = button(t("Envoyer à") + " " + item.targets, async () => {
          send.disabled = true;
          try {
            await replay([item]);
            notice.textContent = t("Relais mis en file.");
            send.remove();
          } catch (error) {
            notice.textContent = t(error.message);
            send.disabled = false;
          }
        }, "outline");
        card.append(send);
      }
    } else if (replay && item.targets) card.append(button(t("Relayer ce message"), async () => {
      await replay([item]);
      status(t("Relais mis en file."));
    }, "outline"));
    node.append(card);
  }
}
