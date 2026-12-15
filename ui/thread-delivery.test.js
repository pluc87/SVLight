import { test } from "node:test";
import { configureEffort, requireEffort } from "./worker-settings.js";
import { assistantReplies } from "./agent-replies.js";
import assert from "node:assert/strict";
import { migrateGroups, pendingCount, pruneJournal, recoverAttempts, rollbackGroups } from "./thread-delivery.js";
import { answerDecision, automaticWorkerRequests, coordinatorUserPrompt, createThreadExchange, launchWorker, memberKey, pairKey,
  parseLinkedReply, splitLinkedReply, relayBlockedUntil, relayHourlyLimit, relayMissionReview, repeatedRelay, resolveHeldRelay,
  retryDelivery, threadPrompt, workerNames } from "./thread-exchange.js";
import { threadStore } from "./thread-store.js";
import { beforeLinkedSubmission, linkedAvailability } from "./thread-availability.js";
import { acpPromptReceipt, codexPromptReceipt, deferredCodexHistory, linkedMessageMarker, matchesLiveReceipt, zcodePromptReceipt } from "./thread-receipts.js";

const sender = { agent: "codex", id: "sender", alias: "FIL-1" };
const target = { agent: "vibe", id: "target", alias: "FIL-2" };
const to = memberKey(target);
const from = memberKey(sender);
const job = { id: "message", from, to, kind: "relay", text: "Progression", at: 1 };

for (const provider of ["codex", "claude", "vibe", "opencode", "zcode"]) {
  test(provider + " allows one automatic worker and optional effort", () => {
    const { workers } = parseLinkedReply("COULOIR " + provider.toUpperCase() + ": Relire le dossier", [], to);
    assert.deepEqual(workers, [{ provider, worker: "Relire le dossier" }]);
    assert.ok(Object.hasOwn(workerNames, provider));
    const request = { id: "new", provider, from: to, text: workers[0].worker };
    const state = group({ workers: [request, { ...request, id: "another" }] });
    assert.deepEqual(automaticWorkerRequests(state), [request]);
    assert.deepEqual(automaticWorkerRequests({ ...state, taskCoordinator: null }), []);
    assert.match(threadPrompt(state, job, member => member.agent), new RegExp("COULOIR " + provider.toUpperCase() + ":"));
    const parsed = parseLinkedReply("COULOIR " + provider + " HIGH: Relire le dossier", [], to);
    assert.deepEqual(parsed.workers, [{ provider, worker: "Relire le dossier", effort: "high" }]);
    request.autoError = "unavailable";
    assert.deepEqual(automaticWorkerRequests(state), []);
    const member = { agent: provider, id: "fresh" };
    launchWorker(state, request.id, member);
    assert.deepEqual(automaticWorkerRequests(state), []);
    assert.equal(state.exchange.queue.length, 1);
    assert.equal(state.exchange.queue[0].to, memberKey(member));
    assert.throws(() => launchWorker(state, request.id, member));
  });
}

test("worker effort must be advertised and confirmed before dispatch", async () => {
  const t = text => text;
  const option = { id: "custom", category: "thought_level", currentValue: "low",
    options: [{ options: [{ value: "low" }, { value: "high" }] }] };
  const configured = [{ ...option, currentValue: "high" }];
  const result = await configureEffort([option], "high", async params => {
    assert.deepEqual(params, { id: "custom", value: "high" });
    return { configOptions: configured };
  }, t);
  assert.equal(result, configured);
  assert.equal(await configureEffort(configured, "high", assert.fail, t), configured);
  await assert.rejects(configureEffort([], "high", assert.fail, t), /indisponible/);
  await assert.rejects(configureEffort([option], "max", assert.fail, t), /indisponible/);
  await assert.rejects(configureEffort([option], "high", async () => ({ configOptions: [option] }), t), /confirmé/);
  assert.throws(() => requireEffort(["low", "medium"], "high", t), /indisponible/);
  assert.deepEqual(parseLinkedReply("COULOIR CLAUDE unknown: Test", [], to).workers, []);
});

function group(exchange = {}) {
  return { id: "fixture", name: "Fixture", notes: [], coordinator: to, taskCoordinator: to,
    members: [sender, target], exchange: { queue: [], journal: [], ready: [from, to], timers: {}, ...exchange } };
}

test("direct approval in the coordinator conversation supplies routing context without a separate relay turn", async t => {
  fakeWindow(t);
  const fixture = group();
  const label = member => member.alias;
  const text = "ok go";
  const prompt = coordinatorUserPrompt([fixture], target, text, label);
  assert.ok(prompt.includes("Ce message direct compte comme un tour SVLight."));
  assert.ok(prompt.includes("Message direct de l’utilisateur :\n" + JSON.stringify(text)));
  assert.equal(coordinatorUserPrompt([fixture], sender, text, label), text);
  assert.equal(coordinatorUserPrompt([fixture, { ...fixture, id: "other" }], target, text, label), text);
  assert.equal(coordinatorUserPrompt([{ ...fixture, exchange: { ...fixture.exchange, paused: "user" } }], target, text, label), text);
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, label, changed() {},
  });
  await exchange.receive(target, "TÂCHE FIL-1: Exécuter le lot préparé.");
  assert.deepEqual(fixture.exchange.queue.map(job => [job.kind, job.to, job.text]),
    [["task", from, "Exécuter le lot préparé."]]);
});

test("agent language preserves historical relay markers and the original question", t => {
  const storage = new Map([["vslight.uiLanguage", "fr"], ["vslight.agentLanguage", "en"]]);
  fakeWindow(t, storage);
  const fixture = group();
  const decision = { id: "original-question", question: "Faut-il relancer ?" };
  const input = { ...job, kind: "decision", decision, text: "Nein", attemptId: "attempt-1" };
  const prompt = threadPrompt(fixture, input, member => member.agent);
  assert.match(prompt, /Reply in English/);
  assert.match(prompt, /You are the coordinator/);
  assert.match(prompt, /COULOIR CODEX:/);
  assert.match(prompt, /Identifiant de la décision : original-question/);
  assert.ok(prompt.includes(linkedMessageMarker(input.id, input.attemptId)));
  assert.ok(prompt.includes(JSON.stringify(decision.question)));
  assert.ok(prompt.includes(JSON.stringify(input.text)));
  for (const [locale, reply] of [["de", /Antworte auf Deutsch/], ["es", /Responde en español/]]) {
    storage.set("vslight.agentLanguage", locale);
    const localized = threadPrompt(fixture, input, member => member.agent);
    assert.match(localized, reply);
    assert.match(localized, /COULOIR CODEX:/);
    assert.ok(localized.includes(JSON.stringify(input.text)));
  }
});

function fakeWindow(t, storage = new Map(), schedule = () => {}) {
  const claimed = new Set();
  const waiting = new Map();
  t.mock.method(globalThis, "setTimeout", schedule);
  t.mock.method(globalThis, "clearTimeout", () => {});
  const locks = {
    query: async () => ({ held: Array.from(claimed, (name) => ({ name })) }),
    request(name, options, run) {
      if (!run) { run = options; options = {}; }
      if (options.ifAvailable && waiting.has(name)) return Promise.resolve(run(null));
      const request = (waiting.get(name) ?? Promise.resolve()).catch(() => {}).then(async () => {
        claimed.add(name);
        try { return await run({ name }); }
        finally { claimed.delete(name); }
      });
      waiting.set(name, request);
      const clear = () => { if (waiting.get(name) === request) waiting.delete(name); };
      request.then(clear, clear);
      return request;
    },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  } });
}

test("une tentative réservée reprend avec le même message et garde une place sur 150", () => {
  const queued = Array.from({ length: 149 }, (_, i) => ({ ...job, id: "queued-" + i }));
  const { exchange } = group({ queue: queued,
    journal: [{ ...job, attemptId: "attempt-1", attempt: 1, phase: "reserved" }], inFlight: [job.id] });
  assert.equal(pendingCount(exchange), 150);
  assert.equal(recoverAttempts(exchange, () => true, 10), false);
  assert.equal(recoverAttempts(exchange, () => false, 11), true);
  assert.equal(pendingCount(exchange), 150);
  assert.equal(exchange.queue[0].id, job.id);
  assert.equal(exchange.queue[0].previousAttempts[0].attemptId, "attempt-1");
  assert.equal(exchange.queue[0].previousAttempts[0].phase, "not_submitted");
});

test("une remise possible reste visible, même après saturation du journal et reprise répétée", () => {
  for (const phase of ["submitting", "accepted"]) {
    const attempt = { ...job, phase, attemptId: "attempt-1", attempt: 1 };
    const fixture = group({ paused: "user", journal: [attempt], inFlight: [job.id] });
    const { exchange } = fixture;
    assert.equal(recoverAttempts(exchange, () => false, 42), true);
    assert.equal(recoverAttempts(exchange, () => false, 43), false);
    assert.equal(exchange.queue.length, 0);
    assert.equal(attempt.phase, "uncertain");
    assert.equal(attempt.lastEvent, 42);
    exchange.journal.push(...Array.from({ length: 65 }, (_, i) => ({ id: i, phase: "completed" })));
    pruneJournal(exchange);
    assert.ok(exchange.journal.includes(attempt));
    retryDelivery(fixture, job.id, "attempt-1");
    assert.equal(exchange.queue[0].id, job.id);
    assert.equal(exchange.queue[0].previousAttempts[0].phase, "uncertain");
    assert.throws(() => retryDelivery(fixture, job.id, "attempt-1"));
  }
});

test("la copie de retour arrière range les envois sans perdre l’original", () => {
  const fixture = group({ queue: [{ ...job }], journal: [{ ...job, id: "legacy" }], inFlight: "legacy",
    timers: { [to]: { due: 4 } } });
  const original = JSON.stringify([fixture]);
  const migrated = migrateGroups(JSON.parse(original), 50);
  const [rollback] = rollbackGroups(migrated);
  assert.equal(rollback.exchange.paused, "user");
  assert.deepEqual(rollback.exchange.queue, []);
  assert.deepEqual(rollback.exchange.timers, {});
  assert.equal(rollback.taskCoordinator, undefined);
  assert.equal(rollback.exchange.journal.length, 2);
  assert.ok(rollback.exchange.journal.every(({ retried }) => retried));
  assert.equal(migrated[0].exchange.journal[0].phase, "uncertain");
  assert.equal(JSON.stringify([fixture]), original);
});

test("une version périmée de décision ne met aucun message en file", () => {
  const fixture = group({ decisions: [{ id: "decision", from, question: "Périmètre ?", revision: 3 }] });
  assert.throws(() => answerDecision(fixture, "decision", "Oui", { question: "Périmètre ?", revision: 1 }));
  assert.equal(fixture.exchange.queue.length, 0);
  answerDecision(fixture, "decision", "Oui", { question: "Périmètre ?", revision: 3 });
  assert.deepEqual(fixture.exchange.queue[0].decision, { id: "decision", question: "Périmètre ?" });
});

test("la migration redémarre depuis la sauvegarde exacte si la première écriture Rust échoue", async (t) => {
  const scope = "vslight.linkedThreads:" + JSON.stringify(["fixture", "work"]);
  const original = JSON.stringify([group({ queue: [job] })], null, 2);
  const storage = new Map([[scope, original]]);
  fakeWindow(t, storage);
  let snapshot, fail = true;
  const store = threadStore({ key: () => scope, enabled: () => true, normalize() {}, changed() {},
    api: async (_route, body) => {
      if (body.operation === "read") return snapshot ?? null;
      if (fail) throw Error("Interruption simulée");
      snapshot = { groups: structuredClone(body.groups), revision: 1 };
      return { revision: 1 };
    },
  });
  await assert.rejects(store.refresh(), /Interruption simulée/);
  assert.equal(storage.get(scope + ":before-rust"), original);
  assert.equal(JSON.parse(storage.get(scope))[0].exchange.queue.length, 0);
  fail = false;
  await store.refresh();
  assert.equal(snapshot.groups[0].exchange.queue[0].id, job.id);
  assert.equal(storage.get(scope + ":before-rust"), original);
});

test("long reports keep both ends and oversized relays fail without partial delivery", async t => {
  fakeWindow(t);
  const fixture = group();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, label: member => member.alias, changed() {} });
  const parts = assistantReplies();
  const report = "Début\n" + "é".repeat(28_000) + "x".repeat(6_000) + "\nFin";
  parts.update("a", "RELAIS FIL-2: ");
  parts.update("a", report + "\nFIN RELAIS", true);
  await exchange.receive(sender, parts.values());
  assert.equal(fixture.exchange.queue.length, 1);
  assert.equal(fixture.exchange.queue[0].text, report);
  assert.ok(threadPrompt(fixture, fixture.exchange.queue[0], member => member.alias).includes(JSON.stringify(report)));
  await assert.rejects(exchange.receive(sender, "RELAIS FIL-2: " + "é".repeat(32_000)), /64 000/);
  await assert.rejects(exchange.receive(sender, "RELAIS FIL-2: \nFIN RELAIS"), /vide/);
  assert.equal(fixture.exchange.queue.length, 1);
});

test("un relais collé à une annonce reste un brouillon jusqu’au clic, sans double envoi", async t => {
  fakeWindow(t);
  const fixture = group();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, label: member => member.alias, changed() {},
  });
  const text = "Bilan transmis au coordinateur.RELAIS FIL-1: Première partie\r\n\r\nLUC: exemple\r\nDernier point. FIN RELAIS";
  const { body, drafts, directives } = splitLinkedReply(text);
  assert.equal(body, "Bilan transmis au coordinateur.");
  assert.deepEqual(directives, []);
  assert.deepEqual(drafts, [{ manual: true, targets: "FIL-1", text: "Première partie\n\nLUC: exemple\nDernier point." }]);
  assert.equal(splitLinkedReply("~~~\n" + text + "\n~~~").drafts.length, 0);
  assert.equal(splitLinkedReply("Annonce.RELAIS FIL-1: message tronqué").drafts.length, 0);
  await exchange.receive(target, text);
  assert.equal(fixture.exchange.queue.length, 0);
  assert.equal(fixture.exchange.decisions?.length || 0, 0);
  await exchange.receive(target, drafts);
  const [sent] = fixture.exchange.queue;
  assert.deepEqual([sent.from, sent.to, sent.text], [to, from, drafts[0].text]);
  await assert.rejects(exchange.receive(target, drafts), /déjà/);
  fixture.exchange.journal.push({ ...fixture.exchange.queue.shift(), phase: "uncertain" });
  await assert.rejects(exchange.receive(target, drafts), /déjà/);
  assert.equal(fixture.exchange.queue.length, 0);
});

test("questions ordinaires au coordinateur, confirmation personnelle à l’auteur et questions entre pairs", async t => {
  fakeWindow(t);
  const fixture = group();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, label: member => member.alias, changed() {},
  });
  await exchange.receive(sender, "LUC format: Quel format ?");
  await exchange.receive(sender, "LUC format: Quel format ?");
  assert.equal(fixture.exchange.decisions?.length || 0, 0);
  const [relay] = fixture.exchange.queue;
  assert.deepEqual([fixture.exchange.queue.length, relay.kind, relay.from, relay.to], [1, "relay", from, to]);
  assert.match(relay.text, /Quel format/);
  await exchange.receive(sender, "LUC! publication: Publication externe irréversible, confirmes-tu ?");
  const [personal] = fixture.exchange.decisions;
  assert.equal(personal.personal, true);
  assert.doesNotMatch(threadPrompt(fixture, job, m => m.agent), /Publication externe irréversible/);
  await assert.rejects(exchange.receive(target, "RETIRER QUESTION " + personal.id + ": Sans objet"), /auteur/);
  assert.equal(personal.answer, undefined);
  answerDecision(fixture, personal.id, "Non", personal);
  assert.equal(fixture.exchange.queue.at(-1).to, from);
  await exchange.receive(target, "LUC: Question regroupée ?");
  assert.equal(fixture.exchange.decisions.at(-1).from, to);
  delete fixture.coordinator;
  await exchange.receive(sender, "LUC: Entre pairs ?");
  assert.equal(fixture.exchange.decisions.at(-1).question, "Entre pairs ?");
});

test("neuf demandes distinctes restent visibles au coordinateur jusqu’à leur liaison", async t => {
  fakeWindow(t);
  const fixture = group();
  fixture.members = [target];
  fixture.exchange.ready = [to];
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, label: member => member.alias, changed() {},
  });
  const reply = Array.from({ length: 9 }, (_, i) => "COULOIR CODEX: Mission " + (i + 1)).join("\n");
  await exchange.receive(target, reply);
  await exchange.receive(target, reply);
  assert.equal(fixture.exchange.workers.length, 9);
  const prompt = () => threadPrompt(fixture, job, member => member.agent);
  assert.match(prompt(), /Mission 9/);
  assert.match(prompt(), /Une réponse à une question LUC ne crée aucun couloir/);
  for (const [i, request] of fixture.exchange.workers.entries()) {
    launchWorker(fixture, request.id, { agent: "codex", id: "worker-" + i });
  }
  assert.equal(fixture.members.length, 10);
  assert.equal(fixture.exchange.queue.filter(task => task.kind === "task").length, 9);
  assert.doesNotMatch(prompt(), /Mission 9/);
});

test("une réponse de tour rejouée ne crée qu’un seul relais, même si le premier a quitté la file", async () => {
  const fixture = group();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, label: (member) => member.alias, changed() {},
  });
  const reply = "RELAIS FIL-2: Progression\nFIN RELAIS";
  await exchange.receive(sender, reply, { turnId: "provider-turn" });
  assert.equal(fixture.exchange.queue.length, 1);
  fixture.exchange.queue.length = 0;
  await exchange.receive(sender, reply, { turnId: "provider-turn" });
  assert.equal(fixture.exchange.queue.length, 0);
});

test("le moteur persiste l’envoi avant l’appel et ne relance pas une erreur ambiguë", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const fixture = group({ queue: [job] });
  const owner = { panel: { running: true } };
  const finished = Promise.withResolvers();
  let submissions = 0;
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
    changed() {
      if (fixture.exchange.journal[0]?.phase === "uncertain") finished.resolve();
    },
    failed: finished.reject,
    async deliver(_member, text, canStart) {
      ++submissions;
      assert.equal(canStart, false);
      assert.equal(fixture.exchange.journal[0]?.phase, "submitting");
      assert.match(text, /message message · tentative /);
      throw Error("IPC interrompu après un envoi possible");
    },
  });
  exchange.wake();
  await timers.shift()();
  await finished.promise;
  exchange.wake();
  await timers.shift()();
  assert.equal(submissions, 1);
  assert.equal(fixture.exchange.queue.length, 0);
  assert.equal(fixture.exchange.journal[0].phase, "uncertain");
});

test("une authentification refusée avant envoi conserve la file et exige une reprise", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const fixture = group({ queue: [job] });
  const owner = { panel: { running: true } };
  const finished = Promise.withResolvers();
  let submissions = 0;
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
    changed() {
      if (fixture.exchange.queue[0]?.awaitAction) finished.resolve();
    },
    failed: finished.reject,
    async deliver() {
      ++submissions;
      throw beforeLinkedSubmission("authentication");
    },
  });
  exchange.wake();
  await timers.shift()();
  await finished.promise;
  exchange.wake();
  await timers.shift()();
  assert.equal(submissions, 1);
  assert.equal(fixture.exchange.queue[0].id, job.id);
  assert.equal(fixture.exchange.queue[0].block, "authentication");
  assert.equal(fixture.exchange.queue[0].previousAttempts[0].phase, "not_submitted");
  assert.equal(fixture.exchange.journal.length, 0);
});

test("l’ancien plafond de huit ne retient plus les cinq parties différentes", () => {
  const now = Date.now();
  const key = pairKey(from, to);
  const parts = Array.from({ length: 5 }, (_, i) => ({ ...job, id: String(i), text: "Partie " + (i + 1) + "/5" }));
  const fixture = group({ queue: parts, pairs: { [key]: { since: now, count: 8, until: now + 3_600_000 } } });
  assert.equal(relayHourlyLimit(fixture), 60);
  for (const part of parts) {
    assert.equal(relayBlockedUntil(fixture, part, now), 0);
    assert.equal(repeatedRelay(fixture.exchange, part, now), false);
  }
  fixture.relayHourlyLimit = 8;
  assert.equal(relayBlockedUntil(fixture, { ...job, from: to, to: from }, now), now + 3_600_000);
  assert.equal(relayBlockedUntil(fixture, job, now + 3_600_000), 0);
  assert.equal(relayBlockedUntil(fixture, { ...job, kind: "task" }, now), 0);
  resolveHeldRelay(fixture, "0", true);
  assert.equal(relayBlockedUntil(fixture, parts[0], now), 0);
  assert.ok(relayBlockedUntil(fixture, parts[1], now));
  assert.equal(fixture.exchange.pairs[key].count, 8);
  fixture.relayHourlyLimit = 501;
  assert.equal(relayHourlyLimit(fixture), 60);
});

test("seule la troisième répétition dans le même sens requiert une décision", () => {
  const now = Date.now();
  const first = { ...job, id: "1", text: "Point   final", at: now - 20_000, phase: "completed" };
  const next = { ...job, id: "3", text: "Point final" };
  const fixture = group({ queue: [next], journal: [first] });
  const ex = fixture.exchange;
  assert.equal(repeatedRelay(ex, next, now), false);
  ex.journal.push({ ...first, id: "2" });
  assert.equal(repeatedRelay(ex, next, now), true);
  assert.equal(repeatedRelay(ex, next, now + 600_000), false);
  assert.equal(repeatedRelay(ex, { ...next, text: "Point final 2" }, now), false);
  assert.equal(repeatedRelay(ex, { ...next, from: to, to: from }, now), false);
  next.repeatHeld = true;
  resolveHeldRelay(fixture, next.id, true);
  assert.equal(repeatedRelay(ex, next, now), false);
  ex.queue.push({ ...job, id: "cancel", repeatHeld: true });
  resolveHeldRelay(fixture, "cancel", false);
  assert.deepEqual(ex.queue, [next]);
  assert.equal(ex.journal.at(-1).phase, "cancelled");
});

test("une autorisation ponctuelle distribue uniquement la partie choisie au plafond", async t => {
  const timers = [];
  fakeWindow(t, new Map(), run => timers.push(run));
  const key = pairKey(from, to);
  const parts = [1, 2, 3].map(i => ({ ...job, id: String(i), text: "Partie " + i + "/3" }));
  const fixture = group({ queue: parts, pairs: { [key]: { since: Date.now(), count: 60 } } });
  resolveHeldRelay(fixture, "2", true);
  const finished = Promise.withResolvers();
  const sent = [];
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => ({ panel: { running: true } }),
    label: member => member.alias, failed: finished.reject,
    changed() {
      if (fixture.exchange.journal[0]?.phase === "completed") finished.resolve();
    },
    async deliver(member, text, _canStart, _active, accepted) {
      sent.push(text);
      accepted(acpPromptReceipt(member, { stopReason: "end_turn" }, member.id, "turn"));
      return "Bien reçu";
    },
  });
  exchange.wake();
  await timers.shift()();
  await finished.promise;
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Partie 2\/3/);
  assert.deepEqual(fixture.exchange.queue.map(item => item.id), ["1", "3"]);
  assert.ok(fixture.exchange.queue.every(item => relayBlockedUntil(fixture, item)));
  assert.equal(fixture.exchange.pairs[key].count, 61);
});

test("une paire en pause ne bloque pas une autre paire et le résultat reste inscrit pendant la pause", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const third = { agent: "claude", id: "third", alias: "FIL-3" };
  const other = { ...job, id: "other", to: memberKey(third) };
  const fixture = group({ queue: [job, other],
    pairs: { [pairKey(from, to)]: { since: Date.now(), count: 8, until: Date.now() + 3_600_000 } } });
  fixture.relayHourlyLimit = 8;
  fixture.members.push(third);
  const owner = { panel: { running: true } };
  const finished = Promise.withResolvers();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
    changed() {
      if (fixture.exchange.journal[0]?.phase === "completed") finished.resolve();
    },
    failed: finished.reject,
    async deliver(member, _text, _canStart, _stillActive, accepted) {
      assert.equal(member, third);
      accepted(acpPromptReceipt(third, { stopReason: "end_turn" }, third.id, "third-turn"));
      fixture.exchange.paused = "user";
      return "Terminé";
    },
  });
  exchange.wake();
  await timers.shift()();
  await finished.promise;
  assert.equal(fixture.exchange.queue[0].id, job.id);
  assert.equal(fixture.exchange.journal[0].reply, "Terminé");
  assert.equal(fixture.exchange.journal[0].turnId, "third-turn");
});

test("une proposition issue du relecteur reste à valider avec Tâches auto", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const fixture = group();
  relayMissionReview(fixture, "Vérifier le plan");
  const owner = { panel: { running: true } };
  const finished = Promise.withResolvers();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
    changed() {
      if (fixture.exchange.journal[0]?.phase === "completed") finished.resolve();
    },
    failed: finished.reject,
    async deliver(member) {
      assert.equal(member, target);
      return "TÂCHE FIL-1: Vérifier un point";
    },
  });
  exchange.wake();
  await timers.shift()();
  await finished.promise;
  assert.equal(fixture.exchange.queue.length, 0);
  assert.equal(fixture.exchange.workers[0].requiresApproval, true);
  assert.equal(fixture.exchange.workers[0].worker, undefined);
});

test("chaque adaptateur exige une preuve liée à la session et ignore les signaux partiels", () => {
  const started = codexPromptReceipt(sender, { id: sender.id, turnId: "turn" });
  assert.equal(matchesLiveReceipt(sender, started), true);
  assert.equal(codexPromptReceipt(sender, { id: target.id }), undefined);
  assert.equal(matchesLiveReceipt(target, started), false);
  for (const agent of ["claude", "vibe", "opencode"]) {
    const member = { agent, id: "shared-id" };
    const accepted = acpPromptReceipt(member, { stopReason: "end_turn" }, member.id);
    assert.ok(matchesLiveReceipt(member, accepted));
    assert.equal(acpPromptReceipt(member, { stopReason: "end_turn" }, "wrong-thread"), undefined);
    assert.equal(acpPromptReceipt(member, { stopReason: "cancelled" }, member.id), undefined);
    assert.equal(acpPromptReceipt(member, { role: "agent_message_chunk" }, member.id), undefined);
    assert.equal(acpPromptReceipt(member, { stopReason: "end_turn", loginRequired: true }, member.id), undefined);
  }
  const zcode = { agent: "zcode", id: "shared-id" };
  const completion = { stopReason: "end_turn", vslightZCode: { sessionId: zcode.id, turnId: "current-turn" } };
  assert.ok(matchesLiveReceipt(zcode, zcodePromptReceipt(zcode, completion, zcode.id)));
  assert.equal(zcodePromptReceipt(zcode, completion, "other-session"), undefined);
  assert.equal(zcodePromptReceipt(zcode, { ...completion, vslightZCode: { sessionId: zcode.id } }, zcode.id), undefined);
  assert.equal(zcodePromptReceipt(zcode, { stopReason: "end_turn" }, zcode.id), undefined);
  assert.equal(acpPromptReceipt(zcode, { stopReason: "end_turn" }, zcode.id), undefined);
  assert.equal(matchesLiveReceipt(target, undefined), false);
});

test("deux fenêtres concurrentes envoient le message une seule fois après déplacement du destinataire", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const otherProvider = { agent: "claude", id: target.id, alias: "FIL-3" };
  const fixture = group({ queue: [job] });
  fixture.members.push(otherProvider);
  const owners = [{ panel: { running: false } }, { panel: { running: true } }];
  let destinationWindow = 0;
  let submissions = 0;
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const completed = Promise.withResolvers();
  const windows = owners.map((owner, index) => createThreadExchange({
    key: () => "same-workspace-and-profile", read: () => [fixture], refresh: async () => {},
    mutate: (_scope, _id, change) => navigator.locks.request("fixture-store", () => change(fixture)),
    enabled: () => true, busy: () => index !== destinationWindow && "elsewhere",
    dispatchKey: () => owner, label: (member) => member.alias,
    changed() {
      if (fixture.exchange.journal[0]?.phase === "completed") completed.resolve();
    },
    failed(error) { started.reject(error); completed.reject(error); },
    async deliver(member) {
      ++submissions;
      assert.equal(index, destinationWindow);
      assert.equal(memberKey(member), job.to);
      started.resolve();
      return response.promise;
    },
  }));
  windows[0].wake();
  await timers.shift()();
  assert.equal(fixture.exchange.queue[0].block, "stopped");
  destinationWindow = 1;
  windows[0].wake();
  windows[1].wake();
  await Promise.all(timers.splice(0).map((pump) => pump()));
  windows[1].wake();
  await timers.pop()();
  await started.promise;
  assert.equal(fixture.exchange.journal[0].id, job.id);
  windows[0].wake();
  windows[1].wake();
  await Promise.all(timers.splice(0).map((pump) => pump()));
  assert.equal(submissions, 1);
  response.resolve("Livré");
  await completed.promise;
  assert.equal(fixture.exchange.queue.length, 0);
});

test("occupé, arrêté, déconnecté et connexion requise gardent la demande en file", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const fixture = group({ queue: [job] });
  let state;
  const owner = { panel: { get linkedAvailability() { return linkedAvailability(state); } } };
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
    changed() {}, failed(error) { assert.fail(error); },
    deliver() { assert.fail("Appel du fournisseur alors que le destinataire est indisponible"); },
  });
  for (const [status, code] of [[{ busy: true }, "busy"], [{ running: false }, "stopped"],
    [{ running: false, disconnected: true }, "disconnected"], [{ authentication: true }, "authentication"]]) {
    state = status;
    exchange.wake();
    await timers.pop()();
    assert.equal(fixture.exchange.queue[0].id, job.id);
    assert.equal(fixture.exchange.queue[0].block, code);
    assert.equal(fixture.exchange.journal.length, 0);
  }
});

test("après perte de l’accusé Codex, seul l’historique de la bonne session confirme la remise", async () => {
  const entry = { ...job, to: from, phase: "submitting", attemptId: "exact-attempt" };
  const fixture = group({ journal: [entry], inFlight: [entry.id] });
  recoverAttempts(fixture.exchange, () => false, 1);
  const evidence = { role: "user", turnId: "their-turn",
    text: "SVLight · échange entre agents · Fixture\n\n" + linkedMessageMarker(entry.id, entry.attemptId) };
  const exchange = createThreadExchange({ key: () => "correct-scope", enabled: () => true,
    mutate: async (_storage, _id, change) => change(undefined, [fixture]), changed() {} });
  await exchange.confirmHistory(sender, { id: sender.id, messages: [evidence] }, "wrong-profile");
  await exchange.confirmHistory(sender, { id: target.id, messages: [evidence] }, "correct-scope");
  await exchange.confirmHistory(sender, { id: sender.id, messages: [evidence, evidence] }, "correct-scope");
  await exchange.confirmHistory(sender, { id: sender.id, messages: [{ ...evidence, role: "assistant" }] }, "correct-scope");
  assert.equal(entry.phase, "uncertain");
  assert.equal(fixture.exchange.queue.length, 0);
  await exchange.confirmHistory(sender, { id: sender.id, messages: [evidence] }, "correct-scope");
  assert.equal(entry.evidence, "codex-history");
  assert.equal(entry.turnId, "their-turn");
  assert.equal(entry.phase, "interrupted");
  assert.equal(fixture.exchange.queue.length, 0);
});

test("une coupure après l’accusé persistant conserve la preuve sans rouvrir le tour", () => {
  const marker = { ...job, to: from, phase: "accepted", attemptId: "exact-attempt",
    evidence: "codex-start", turnId: "their-turn", delivered: 11 };
  const { exchange } = group({ journal: [marker], inFlight: [marker.id] });
  assert.equal(recoverAttempts(exchange, () => false, 12), true);
  assert.equal(marker.phase, "interrupted");
  assert.equal(marker.delivered, 11);
  assert.equal(marker.lastEvent, 12);
  assert.equal(marker.turnId, "their-turn");
  assert.equal(exchange.queue.length, 0);
});

test("l’historique lu pendant la restauration confirme uniquement le profil actif", () => {
  let scope = "other-profile";
  let enabled = false;
  const applied = [];
  const history = deferredCodexHistory({ scope: () => scope, enabled: () => enabled,
    async confirm(member, page, observedScope) { applied.push({ member, page, observedScope }); },
    report: assert.fail,
  });
  history.receive({ member: { ...sender, id: "other-thread" }, page: {}, observedScope: scope });
  scope = "current-profile";
  const current = { member: sender, page: {}, observedScope: scope };
  history.receive(current);
  history.flush();
  assert.deepEqual(applied, []);
  enabled = true;
  history.flush();
  history.flush();
  assert.deepEqual(applied, [current]);
});

test("un résultat ZCode non corrélé reste à vérifier et ses directives ne sont pas appliquées", async (t) => {
  const timers = [];
  fakeWindow(t, new Map(), (run) => timers.push(run));
  const zcode = { agent: "zcode", id: "zcode", alias: "FIL-2" };
  const fixture = group({ queue: [{ ...job, to: memberKey(zcode) }] });
  fixture.members = [sender, zcode];
  fixture.coordinator = memberKey(zcode);
  fixture.taskCoordinator = fixture.coordinator;
  const owner = { panel: { running: true } };
  const finished = Promise.withResolvers();
  const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
    refresh: async () => {}, mutate: async (_scope, _id, change) => change(fixture),
    enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
    changed() {
      if (fixture.exchange.journal[0]?.phase === "uncertain") finished.resolve();
    },
    failed: finished.reject,
    async deliver(_member, _text, _start, _active, accepted) {
      // The old panel signals acceptance without a provider turn ID.
      accepted();
      return "TÂCHE FIL-1: Ne pas appliquer";
    },
  });
  exchange.wake();
  await timers.shift()();
  await finished.promise;
  assert.equal(fixture.exchange.queue.length, 0);
  assert.equal(fixture.exchange.workers, undefined);
  assert.equal(fixture.exchange.journal[0].phase, "uncertain");
});

for (const provider of ["codex", "claude", "vibe", "zcode", "opencode"]) {
  test("l’accusé " + provider + " persiste une seule preuve et applique une seule décision", async (t) => {
    const timers = [];
    fakeWindow(t, new Map(), (run) => timers.push(run));
    const recipient = { agent: provider, id: "destination", alias: "FIL-2" };
    const fixture = group({ queue: [{ ...job, to: memberKey(recipient) }] });
    fixture.members = [sender, recipient];
    fixture.coordinator = memberKey(recipient);
    fixture.taskCoordinator = fixture.coordinator;
    const owner = { panel: { running: true } };
    const afterAcceptance = Promise.withResolvers();
    const response = Promise.withResolvers();
    const finished = Promise.withResolvers();
    let acceptances = 0;
    let previousPhase;
    let calls = 0;
    const exchange = createThreadExchange({ key: () => "fixture", read: () => [fixture],
      refresh: async () => {},
      async mutate(_scope, _id, change) {
        const result = change(fixture);
        const phase = fixture.exchange.journal[0]?.phase;
        if (phase === "accepted" && previousPhase !== phase) {
          ++acceptances;
          afterAcceptance.resolve();
        }
        previousPhase = phase;
        return result;
      },
      enabled: () => true, busy: () => false, dispatchKey: () => owner, label: (member) => member.alias,
      changed() {
        if (fixture.exchange.journal[0]?.phase === "completed") finished.resolve();
      },
      failed(error) { afterAcceptance.reject(error); finished.reject(error); },
      async deliver(member, _text, _start, _active, accepted) {
        ++calls;
        const turnId = provider + "-provider-turn";
        let evidence;
        if (provider === "codex") {
          evidence = codexPromptReceipt(member, { id: member.id, turnId });
        } else if (provider === "zcode") {
          evidence = zcodePromptReceipt(member, { stopReason: "end_turn", vslightZCode: { sessionId: member.id, turnId } }, member.id);
        } else {
          evidence = acpPromptReceipt(member, { stopReason: "end_turn" }, member.id);
        }
        accepted({ ...evidence, sessionId: "stale-session" });
        assert.equal(fixture.exchange.journal[0].phase, "submitting");
        accepted(evidence);
        accepted(evidence);
        return response.promise;
      },
    });
    exchange.wake();
    await timers.shift()();
    await afterAcceptance.promise;
    assert.equal(fixture.exchange.journal[0].id, job.id);
    assert.ok(fixture.exchange.journal[0].evidence);
    assert.equal(fixture.exchange.journal[0].turnId,
      ["codex", "zcode"].includes(provider) ? provider + "-provider-turn" : undefined);
    response.resolve("LUC: Continuer le lot ?");
    await finished.promise;
    assert.equal(acceptances, 1);
    assert.equal(calls, 1);
    assert.equal(fixture.exchange.decisions.length, 1);
    assert.equal(fixture.exchange.decisions[0].from, memberKey(recipient));
  });
}
