import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const provider = process.argv[2];
const sessionId = "fixture-" + provider;
const cwd = process.cwd();
const model = { providerId: "fixture", modelId: "simulated" };
const log = (event, details) => appendFileSync(process.env.RECIPE_LOG,
  JSON.stringify({ event, provider, ...details }) + "\n");
const output = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
const notify = (method, params) => output({ method, params });
let previous;
let sequence = 0;
let historyTemporarilyUnavailable = true;
const zcodeEvent = (turnId, type, payload) => notify("session/event", {
  type, payload, sessionId, turnId, seq: ++sequence, deliveryKind: "desktop-continuous",
});
const zstate = () => ({
  session: { sessionId, workspace: { workspacePath: cwd } },
  settings: { mode: { current: "guarded" }, model: { current: model, available: [{ ref: model, label: "Simulation" }] } },
  messages: [],
});

function prompt(id, params, reply) {
  const text = params.content || (params.prompt || []).map(({ text }) => text).join("\n");
  const marker = /Suivi SVLight · message (\S+) · tentative (\S+)/.exec(text);
  if (!marker || params.sessionId !== sessionId) {
    log("unexpected-prompt", { session: params.sessionId });
    output({ id, error: { code: -32602, message: "Invalid fixture prompt" } });
    return;
  }
  const turn = provider + "-" + process.pid + "-" + ++sequence;
  const details = { messageId: marker[1], attemptId: marker[2], sessionId, turn };
  log("received", details);
  log("accepted", details);
  log("executed", details);
  if (provider === "zcode") {
    reply({ accepted: true, sessionId, stateRevision: sequence });
    zcodeEvent(turn, "turn.started", { queryId: params.queryId });
  }
  if (details.messageId.startsWith("POST-")) {
    if (previous) {
      if (provider === "zcode") {
        zcodeEvent(previous.turn, "turn.completed", { resultType: "success", response: "Stale result" });
      } else {
        output({ id: previous.id, result: { stopReason: "end_turn" } });
      }
      log("late-ack", { ...details, previousTurn: previous.turn, previousMessage: previous.messageId });
    }
    // The test kills the app after acceptance and before this turn has a result.
    return;
  }
  if (text.includes("Identifiant de la décision : ")) {
    log("decision", { ...details, decisionId: /Identifiant de la décision : (\S+)/.exec(text)?.[1],
      questionBound: text.includes('Question d’origine de l’agent :\n"Question fictive 3 ?"'),
      answerBound: text.includes('Décision émise par Luc :\n"Réponse fictive 3"') });
  }
  const textReply = details.messageId === "TEST-DECISIONS" ? [
    ...Array.from({ length: 5 }, (_, i) => "LUC test-" + (i + 1) + ": Question fictive " + (i + 1) + " ?"),
    "FERMER FIL-1: Premier fil fictif terminé.", "FERMER FIL-3: Second fil fictif terminé.",
  ].join("\n") : "Résultat simulé";
  if (provider === "zcode") {
    zcodeEvent(turn, "turn.completed", { resultType: "success", response: textReply });
  } else {
    notify("session/update", { sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: textReply }, messageId: turn + "-item",
    } });
    reply({ stopReason: "end_turn" });
  }
  previous = { id, turn, messageId: details.messageId };
  log("finished", details);
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  if (id == null) return;
  const reply = (result = {}) => output({ id, result });
  if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: {} } });
  if (provider === "codex") {
    const thread = (id) => ({ id, cwd, name: id, model: "fixture", sourceKind: "appServer" });
    const failure = (code, message) => output({ id, error: { code, message } });
    if (method === "thread/read" || method === "thread/resume") {
      log(method, { sessionId: params.threadId });
      if (params.threadId === "fixture-missing") return failure(-32602, "thread not found");
      return reply({ thread: thread(params.threadId) });
    }
    if (method === "thread/turns/list") {
      log(method, { sessionId: params.threadId, cursor: params.cursor });
      if (params.threadId === "fixture-unavailable" && historyTemporarilyUnavailable) {
        historyTemporarilyUnavailable = false;
        return failure(-32000, "history temporarily unavailable");
      }
      if (params.threadId === "fixture-incomplete" && !params.cursor) {
        return reply({ data: [], nextCursor: "remaining-page" });
      }
      const text = params.cursor ? "Page précédente chargée" : "Historique chargé après réessai";
      return reply({ data: [{ id: "fixture-turn", items: [{ id: "fixture-reply", type: "agentMessage", text }] }],
        nextCursor: null });
    }
    if (method === "thread/list") return reply({ data: [thread("fixture-recent")], nextCursor: null });
    if (method === "thread/start" || method === "turn/start") {
      log(method, { sessionId: params.threadId });
      return failure(-32601, "Unexpected Codex creation or prompt");
    }
  }
  if (method === "runtime/capabilities") return reply({ sessionWorkspaceRouting: true });
  if (method === "session/create" || method === "session/read") return reply(zstate());
  if (method === "session/new" || method === "session/load") return reply({ sessionId, configOptions: [] });
  if (method === "session/list") return reply({ sessions: [{ sessionId, cwd, title: provider }], nextCursor: null });
  if (method === "session/prompt" || method === "session/send") return prompt(id, params, reply);
  if (method === "turn/start") {
    log("unexpected-prompt", { session: params.threadId });
    return output({ id, error: { code: -32601, message: "Unexpected fixture Codex prompt" } });
  }
  return reply();
});
input.on("close", () => process.exit(0));
