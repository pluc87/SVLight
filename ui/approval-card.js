import { element } from "./dom.js";

export function approvalCard(container, title, detail) {
  const card = element("article", "", "pending-approval");
  const actions = element("div", "", "approval-actions");
  card.append(element("strong", title));
  if (detail) card.append(element("pre", detail.slice(0, 12_000)));
  card.append(actions);
  container.append(card);
  container.hidden = false;
  return { actions, close() { card.remove(); container.hidden = !container.children.length; } };
}
