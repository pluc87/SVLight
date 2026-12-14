const acpAgents = new Set(["claude", "vibe", "opencode"]);
export const codexHistoryEvent = "vslight:codexhistory";

export function publishCodexHistory(member, page, observedScope) {
  if (page.condensed) return;
  const messages = page.messages.flatMap(({ role, text, turnId }) => {
    if (role !== "user" || !text?.startsWith("SVLight · échange entre agents · ")) return [];
    const lines = text.split(/\r?\n/, 3);
    if (lines[1] !== "" || !lines[2]?.startsWith("Suivi SVLight · message ")) return [];
    return [{ role, turnId, text: lines.join("\n") }];
  });
  if (messages.length) document.dispatchEvent(new CustomEvent(codexHistoryEvent, {
    detail: { member, page: { id: page.id, messages }, observedScope },
  }));
}

export function deferredCodexHistory({ scope, enabled, confirm, report }) {
  const pending = new Map();
  const apply = ({ member, page, observedScope }) => confirm(member, page, observedScope).catch(report);
  return {
    receive(detail) {
      if (detail.observedScope !== scope()) return;
      if (enabled()) return apply(detail);
      if (pending.size >= 10) pending.delete(pending.keys().next().value);
      pending.set(detail.member.id, detail);
    },
    flush() {
      if (!enabled()) return;
      for (const detail of pending.values()) if (detail.observedScope === scope()) apply(detail);
      pending.clear();
    },
  };
}

export function linkedMessageMarker(messageId, attemptId) {
  return "Suivi SVLight · message " + messageId + " · tentative " + attemptId;
}

function receipt(member, kind, turnId) {
  return { agent: member.agent, sessionId: member.id, kind,
    turnId: typeof turnId === "string" && turnId.length <= 512 && turnId ? turnId : undefined };
}

// Invoke on the result of this invocation's codex/prompt call. The reply
// reports successful turn/start and includes the destination thread ID.
export function codexPromptReceipt(member, result) {
  if (member.agent === "codex" && member.id && result?.id === member.id) {
    return receipt(member, "codex-start", result.turnId);
  }
}

// Invoke on the result of the matching session/prompt call, after checking the
// connection and destination again. A stream chunk or local write proves less.
export function acpPromptReceipt(member, result, observedSessionId, turnId) {
  if (!member.id || observedSessionId !== member.id || result?.loginRequired) return;
  if (acpAgents.has(member.agent) && ["end_turn", "stop_sequence"].includes(result?.stopReason)) {
    return receipt(member, "acp-completed", turnId);
  }
}

// vslightZCode comes from the Rust correlation of session/send, turn.started
// and the terminal session event for this particular invocation.
export function zcodePromptReceipt(member, result, observedSessionId) {
  const identity = result?.vslightZCode;
  if (member.agent !== "zcode" || !member.id || observedSessionId !== member.id ||
      identity?.sessionId !== member.id || result.stopReason !== "end_turn") return;
  const evidence = receipt(member, "zcode-completed", identity.turnId);
  if (evidence.turnId) return evidence;
}

export function matchesLiveReceipt(member, evidence) {
  if (!member.id || member.id !== evidence?.sessionId || member.agent !== evidence.agent) return false;
  if (member.agent === "codex") return evidence.kind === "codex-start";
  if (member.agent === "zcode") return evidence.kind === "zcode-completed" &&
    typeof evidence.turnId === "string" && evidence.turnId.length > 0 && evidence.turnId.length <= 512;
  return acpAgents.has(member.agent) && evidence.kind === "acp-completed";
}

// Codex history exposes user messages for the selected thread. The persisted
// marker identifies the attempt even when the live acknowledgement was lost.
export function codexHistoryReceipt(member, entry, page) {
  if (member.agent !== "codex" || !member.id || page?.id !== member.id || page.condensed ||
      !entry.attemptId || !Array.isArray(page.messages)) return;
  const marker = linkedMessageMarker(entry.id, entry.attemptId);
  const matches = page.messages.filter((message) => {
    if (message.role !== "user" || typeof message.text !== "string") return false;
    const [header, blank, tracking] = message.text.split(/\r?\n/, 3);
    return header.startsWith("SVLight · échange entre agents · ") && blank === "" && tracking === marker;
  });
  if (matches.length === 1) return receipt(member, "codex-history", matches[0].turnId);
}
