import { existsSync, readFileSync } from "node:fs";
import { findOrphanProcesses } from "./process-sampler.mjs";

// Événements du journal des simulateurs qui signifient « l'agent a commencé d'exécuter ce message ».
export const ACCEPT_EVENTS = new Set(["turn/accepted", "prompt_accepted", "session/send_accepted"]);

// Événements terminaux, et le résultat qu'ils indiquent.
export const OUTCOME_EVENTS = {
  "turn/completed": "completed",
  "turn/interrupted": "interrupted",
  "turn/failed": "failed",
  prompt_end_turn: "completed",
  prompt_cancelled: "interrupted",
  "turn.success": "completed",
  "turn.cancelled": "interrupted",
  "turn.failed": "failed",
};

// Événements qui expliquent une non-exécution.
export const REFUSAL_EVENTS = new Set(["auth_error", "crash_before_accept"]);

/**
 * Lit le journal des simulateurs (une ligne JSON par événement, écrit par chaque processus simulé).
 * Toute ligne illisible est signalée : elle pourrait cacher une perte ou un doublon.
 */
export function parseAuditJournal(text) {
  const records = [];
  const malformedLines = [];
  String(text ?? "")
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (!line.trim()) return;
      try {
        const record = JSON.parse(line);
        if (!record || typeof record !== "object" || typeof record.event !== "string") {
          throw new Error("forme inattendue");
        }
        records.push(record);
      } catch {
        malformedLines.push(index + 1);
      }
    });
  return { records, malformedLines };
}

export function readAuditJournal(path) {
  if (!path || !existsSync(path)) return { records: [], malformedLines: [], missing: Boolean(path) };
  return { ...parseAuditJournal(readFileSync(path, "utf8")), missing: false };
}

/**
 * Rapproche le plan attendu du journal réellement reçu par les agents.
 *
 * plan : une entrée par (messageId, attemptId) :
 *   { messageId, attemptId, agent, threadAlias, sessionId,
 *     expectExecutions: 0 | 1,       // cette tentative doit-elle être exécutée par l'agent ?
 *     expectOutcome: "completed" | "interrupted" | "failed" | "refused" | "none" }
 *     "none" = exécutée mais jamais terminée (plantage après acceptation), c'est attendu.
 *
 * Règles :
 *   - perte        : tentative devant être exécutée, jamais acceptée par l'agent ;
 *   - doublon      : un message exécuté plus de fois que prévu, toutes tentatives confondues ;
 *   - tentative inattendue : exécution d'une tentative qui devait ne pas l'être ;
 *   - mauvais fil  : exécutée par un autre agent ou sur une autre session que prévu ;
 *   - inattendu    : message reçu par un agent mais absent du plan ;
 *   - inachevé     : acceptée, aucun résultat terminal, alors qu'un résultat était attendu.
 */
export function reconcilePlanWithJournal({ plan = [], journal = { records: [] }, trackedPids = [] }) {
  const records = journal.records || [];
  const planById = new Map();
  for (const entry of plan) {
    const list = planById.get(entry.messageId) || [];
    list.push(entry);
    planById.set(entry.messageId, list);
  }

  const lost = [];
  const duplicates = [];
  const unexpectedAttempts = [];
  const misrouted = [];
  const turnMismatches = [];
  const unexpected = [];
  const unfinished = [];
  const outcomeMismatches = [];
  const explained = { completed: 0, interrupted: 0, notDelivered: 0, crashedAfterAccept: 0, failed: 0 };

  // 1. Tout ce que les agents ont accepté d'exécuter.
  for (const messageId of new Set(records.filter((r) => ACCEPT_EVENTS.has(r.event)).map((r) => r.messageId))) {
    const acceptances = records.filter((r) => ACCEPT_EVENTS.has(r.event) && r.messageId === messageId);
    const entries = planById.get(messageId) || [];

    if (entries.length === 0) {
      unexpected.push({ messageId, count: acceptances.length });
      continue;
    }

    const expectedExecutions = entries.reduce((sum, e) => sum + (e.expectExecutions ? 1 : 0), 0);
    if (acceptances.length > expectedExecutions) {
      duplicates.push({
        messageId,
        executions: acceptances.length,
        expected: expectedExecutions,
        attempts: acceptances.map((a) => a.attemptId ?? null),
        turns: acceptances.map((a) => a.turnId ?? null),
      });
    }

    for (const acceptance of acceptances) {
      const entry = entries.find((e) => (e.attemptId ?? null) === (acceptance.attemptId ?? null));
      if (!entry) {
        unexpectedAttempts.push({
          messageId,
          attemptId: acceptance.attemptId ?? null,
          reason: "tentative absente du plan",
        });
        continue;
      }
      if (!entry.expectExecutions) {
        unexpectedAttempts.push({
          messageId,
          attemptId: acceptance.attemptId ?? null,
          reason: "tentative exécutée alors qu'elle ne devait pas l'être",
        });
      }
      const wrongAgent = entry.agent && acceptance.agent && entry.agent !== acceptance.agent;
      const wrongSession =
        entry.sessionId && acceptance.sessionId && entry.sessionId !== acceptance.sessionId;
      if (wrongAgent || wrongSession) {
        misrouted.push({
          messageId,
          attemptId: acceptance.attemptId ?? null,
          expectedAgent: entry.agent,
          observedAgent: acceptance.agent ?? null,
          expectedSession: entry.sessionId ?? null,
          observedSession: acceptance.sessionId ?? null,
        });
      }
      if (entry.turnId && acceptance.turnId && entry.turnId !== acceptance.turnId) {
        turnMismatches.push({
          messageId,
          attemptId: acceptance.attemptId ?? null,
          sessionId: acceptance.sessionId ?? null,
          expectedTurnId: entry.turnId,
          observedTurnId: acceptance.turnId,
        });
      }
    }
  }

  // 2. Chaque tentative du plan doit être expliquée par le journal.
  for (const entry of plan) {
    const mine = records.filter((r) => r.messageId === entry.messageId);
    const accepted = mine.filter(
      (r) => ACCEPT_EVENTS.has(r.event) && (r.attemptId ?? null) === (entry.attemptId ?? null)
    );
    const refused = mine.some(
      (r) => REFUSAL_EVENTS.has(r.event) && (r.attemptId ?? null) === (entry.attemptId ?? null)
    );
    const outcome = entry.expectOutcome;

    if (!entry.expectExecutions) {
      if (accepted.length === 0 && !refused) {
        lost.push({
          messageId: entry.messageId,
          attemptId: entry.attemptId ?? null,
          reason: "tentative non exécutée sans refus explicite (jamais parvenue à l'agent)",
        });
      } else if (accepted.length === 0 && refused) {
        explained.notDelivered++;
      }
      continue;
    }

    if (accepted.length === 0) {
      lost.push({
        messageId: entry.messageId,
        attemptId: entry.attemptId ?? null,
        reason: "devait être exécutée mais n'a jamais été acceptée par l'agent",
      });
      continue;
    }

    const turnId = accepted[0].turnId ?? null;
    const terminal = mine.find(
      (r) => OUTCOME_EVENTS[r.event] && (turnId === null || r.turnId === turnId)
    );
    const observedOutcome = terminal ? OUTCOME_EVENTS[terminal.event] : "none";

    if (observedOutcome === "none") {
      if (outcome === "none") explained.crashedAfterAccept++;
      else {
        unfinished.push({ messageId: entry.messageId, attemptId: entry.attemptId ?? null, turnId });
      }
      continue;
    }
    if (outcome !== observedOutcome) {
      outcomeMismatches.push({
        messageId: entry.messageId,
        attemptId: entry.attemptId ?? null,
        expected: outcome,
        observed: observedOutcome,
      });
      continue;
    }
    if (observedOutcome in explained) explained[observedOutcome]++;
  }

  const orphans = findOrphanProcesses(trackedPids);

  return {
    passed:
      lost.length === 0 &&
      duplicates.length === 0 &&
      unexpectedAttempts.length === 0 &&
      misrouted.length === 0 &&
      turnMismatches.length === 0 &&
      unexpected.length === 0 &&
      unfinished.length === 0 &&
      outcomeMismatches.length === 0 &&
      orphans.length === 0 &&
      (journal.malformedLines?.length ?? 0) === 0 &&
      !journal.missing,
    planEntries: plan.length,
    expectedExecutions: plan.reduce((sum, e) => sum + (e.expectExecutions ? 1 : 0), 0),
    acceptancesObserved: records.filter((r) => ACCEPT_EVENTS.has(r.event)).length,
    explained,
    lost,
    duplicates,
    unexpectedAttempts,
    misrouted,
    turnMismatches,
    unexpected,
    unfinished,
    outcomeMismatches,
    malformedLines: journal.malformedLines ?? [],
    journalMissing: Boolean(journal.missing),
    orphanProcesses: orphans,
  };
}
