import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcilePlanWithJournal, parseAuditJournal } from "../lib/verify.mjs";

const base = { messageId: "m1", attemptId: "a1", agent: "codex", sessionId: "s1" };

const accepted = (over = {}) => ({ event: "turn/accepted", messageId: "m1", attemptId: "a1", agent: "codex", sessionId: "s1", turnId: "t1", ...over });
const done = (over = {}) => ({ event: "turn/completed", messageId: "m1", attemptId: "a1", agent: "codex", sessionId: "s1", turnId: "t1", ...over });

test("un journal conforme au plan passe", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records: [accepted(), done()] } });
  assert.equal(result.passed, true);
  assert.equal(result.acceptancesObserved, 1);
  assert.equal(result.explained.completed, 1);
});

test("une disparition est détectée : message attendu, jamais accepté par l'agent", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records: [] } });
  assert.equal(result.passed, false);
  assert.equal(result.lost.length, 1);
  assert.match(result.lost[0].reason, /jamais été acceptée/);
});

test("une double exécution est détectée, même sous deux tentatives différentes", () => {
  const plan = [
    { ...base, attemptId: "a1", expectExecutions: 0, expectOutcome: "none" },
    { ...base, attemptId: "a2", expectExecutions: 1, expectOutcome: "completed" },
  ];
  // La tentative 1 était censée ne jamais parvenir à l'agent ; elle a pourtant été exécutée.
  const records = [accepted({ attemptId: "a1", turnId: "t1" }), accepted({ attemptId: "a2", turnId: "t2" }), done({ attemptId: "a2", turnId: "t2" })];
  const result = reconcilePlanWithJournal({ plan, journal: { records } });
  assert.equal(result.passed, false);
  assert.equal(result.duplicates.length, 1);
  assert.equal(result.duplicates[0].executions, 2);
  assert.equal(result.unexpectedAttempts.length, 1);
});

test("une nouvelle tentative après coupure avant acceptation n'exécute qu'une fois", () => {
  const plan = [
    { ...base, attemptId: "a1", expectExecutions: 0, expectOutcome: "none" },
    { ...base, attemptId: "a2", expectExecutions: 1, expectOutcome: "completed" },
  ];
  const records = [
    { event: "crash_before_accept", messageId: "m1", attemptId: "a1" },
    accepted({ attemptId: "a2", turnId: "t2" }),
    done({ attemptId: "a2", turnId: "t2" }),
  ];
  const result = reconcilePlanWithJournal({ plan, journal: { records } });
  assert.equal(result.passed, true);
  assert.equal(result.explained.completed, 1);
  assert.equal(result.duplicates.length, 0);
});

test("une coupure après acceptation reste expliquée, sans seconde exécution", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "none" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records: [accepted()] } });
  assert.equal(result.passed, true);
  assert.equal(result.explained.crashedAfterAccept, 1);
});

test("un tour accepté mais jamais terminé est signalé lorsqu'un résultat était attendu", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records: [accepted()] } });
  assert.equal(result.passed, false);
  assert.equal(result.unfinished.length, 1);
});

test("un résultat différent de celui attendu est signalé", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records: [accepted(), done({ event: "turn/interrupted" })] } });
  assert.equal(result.passed, false);
  assert.equal(result.outcomeMismatches[0].observed, "interrupted");
});

test("une exécution sur le mauvais agent ou la mauvaise session est détectée", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const other = [accepted({ sessionId: "s-autre", turnId: "t9" }), done({ sessionId: "s-autre", turnId: "t9" })];
  const result = reconcilePlanWithJournal({ plan, journal: { records: other } });
  assert.equal(result.passed, false);
  assert.equal(result.misrouted.length, 1);
  assert.equal(result.misrouted[0].observedSession, "s-autre");
});

test("un message reçu par un agent mais absent du plan est détecté", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const records = [accepted(), done(), accepted({ messageId: "m-inconnu", attemptId: "x", turnId: "t7" })];
  const result = reconcilePlanWithJournal({ plan, journal: { records } });
  assert.equal(result.passed, false);
  assert.deepEqual(result.unexpected.map((u) => u.messageId), ["m-inconnu"]);
});

test("un refus explicite (connexion expirée) explique une tentative non exécutée", () => {
  const plan = [{ ...base, expectExecutions: 0, expectOutcome: "refused" }];
  const records = [{ event: "auth_error", messageId: "m1", attemptId: "a1" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records } });
  assert.equal(result.passed, true);
  assert.equal(result.explained.notDelivered, 1);
});

test("une tentative non exécutée sans refus explicite est une perte", () => {
  const plan = [{ ...base, expectExecutions: 0, expectOutcome: "none" }];
  const result = reconcilePlanWithJournal({ plan, journal: { records: [] } });
  assert.equal(result.passed, false);
  assert.equal(result.lost.length, 1);
});

test("un processus encore vivant est un orphelin ; un identifiant mort n'en est pas un", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  const journal = { records: [accepted(), done()] };
  const orphan = reconcilePlanWithJournal({ plan, journal, trackedPids: [process.pid] });
  assert.equal(orphan.passed, false);
  assert.deepEqual(orphan.orphanProcesses, [process.pid]);
  const clean = reconcilePlanWithJournal({ plan, journal, trackedPids: [2147483646] });
  assert.equal(clean.passed, true);
});

test("une discordance sur turnId entre le plan et le journal des agents est détectée (4 identifiants)", () => {
  const plan = [{ ...base, turnId: "t-attendu", expectExecutions: 1, expectOutcome: "completed" }];
  const records = [accepted({ turnId: "t-autre" }), done({ turnId: "t-autre" })];
  const result = reconcilePlanWithJournal({ plan, journal: { records } });
  assert.equal(result.passed, false);
  assert.equal(result.turnMismatches.length, 1);
  assert.equal(result.turnMismatches[0].expectedTurnId, "t-attendu");
  assert.equal(result.turnMismatches[0].observedTurnId, "t-autre");
});

test("un journal absent ou illisible ne passe pas silencieusement", () => {
  const plan = [{ ...base, expectExecutions: 1, expectOutcome: "completed" }];
  assert.equal(reconcilePlanWithJournal({ plan, journal: { records: [], missing: true } }).passed, false);
  const parsed = parseAuditJournal('{"event":"turn/accepted","messageId":"m1"}\n{pas du json\n');
  assert.equal(parsed.records.length, 1);
  assert.deepEqual(parsed.malformedLines, [2]);
  assert.equal(reconcilePlanWithJournal({ plan, journal: { ...parsed, missing: false } }).passed, false);
});
