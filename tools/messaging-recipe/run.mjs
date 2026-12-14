import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

const [executable, output, ...providers] = process.argv.slice(2);
const agents = { claude: "CLAUDE_ACP", vibe: "VIBE_ACP", opencode: "OPENCODE", zcode: "ZCODE" };
if (!executable || !output || !providers.length ||
    providers.some((provider) => !Object.hasOwn(agents, provider) && !["codex-history", "decisions"].includes(provider))) {
  throw Error("Usage: node run.mjs <instrumented.exe> <output> claude vibe opencode zcode codex-history decisions");
}
const simulator = fileURLToPath(new URL("./provider.mjs", import.meta.url));
const binarySha256 = createHash("sha256").update(readFileSync(executable)).digest("hex");
const matrixPath = join(output, "matrix.json");
const matrix = existsSync(matrixPath) ? JSON.parse(readFileSync(matrixPath, "utf8")) : { binarySha256, providers: {} };
if (matrix.binarySha256 !== binarySha256) throw Error("La matrice existante appartient à un autre binaire.");

async function wait(read, label, timeout = 24_000) {
  const deadline = Date.now() + timeout;
  let error;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
    } catch (failure) { error = failure; }
    await pause(125);
  }
  throw Error("Délai " + label + (error ? " · " + error.message : ""));
}

function connect(directory) {
  async function evaluate(expression) {
    const id = randomUUID();
    const staging = join(directory, id + ".request");
    const reply = join(directory, id + ".json");
    writeFileSync(staging, JSON.stringify({ id, expression }));
    renameSync(staging, join(directory, "request.json"));
    const response = await wait(() => existsSync(reply) && JSON.parse(readFileSync(reply, "utf8")), "réponse WebView", 8_000);
    if (response.error) throw Error(response.error);
    return response.result;
  }
  return {
    eval: evaluate,
    call(route, body = {}) {
      return evaluate("window.__TAURI_INTERNALS__.invoke('desktop_request'," + JSON.stringify({ route, params: {}, body }) + ")");
    },
    click(selector) { return evaluate("document.querySelector(" + JSON.stringify(selector) + ")?.click()"); },
  };
}

async function run(provider, results) {
  const folder = join(output, provider + "-" + randomUUID());
  const data = join(folder, "data");
  const workspace = join(folder, "workspace");
  const log = join(folder, "provider.jsonl");
  const env = { ...process.env, VSLIGHT_DATA_DIR: data, RECIPE_LOG: log };
  for (const directory of [workspace, join(data, "workspace-profiles"), join(data, "trusted-workspaces"), join(data, "profiles", "recipe")]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(join(workspace, "fixture.txt"), "Banc de messagerie\n");
  const canonical = realpathSync.native(workspace);
  const hash = createHash("sha256").update(canonical).digest("hex");
  writeFileSync(join(data, "trusted-workspaces", hash), "trusted-workspace-v1");
  writeFileSync(join(data, "workspace-profiles", hash), "recipe");
  for (const [agent, variable] of Object.entries({ ...agents, codex: "CODEX" })) {
    const wrapper = join(folder, agent + ".cmd");
    writeFileSync(wrapper, '@echo off\r\n"' + process.execPath + '" "' + simulator + '" ' + agent + " %*\r\n");
    env["VSLIGHT_" + variable] = wrapper;
  }

  const scope = [canonical, "recipe"];
  const revisionKey = "vslight.linkedThreads:" + JSON.stringify(scope) + ":revision";
  const agentName = provider === "decisions" ? "claude" : provider;
  const member = { agent: agentName, id: "fixture-" + agentName, alias: "FIL-2" };
  const sender = { agent: "codex", id: "fixture-sender", alias: "FIL-1" };
  const identity = ({ agent, id }) => JSON.stringify([agent, id]);
  const from = identity(sender);
  const to = identity(member);
  const emptyGroup = { id: "recipe", name: "Recette", members: [sender, member], notes: [],
    exchange: { ready: [from, to], queue: [], journal: [], timers: {} } };
  const beforeId = "PRE-" + provider;
  const afterId = "POST-" + provider;
  const events = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [];
  const findEvent = (messageId, event) => events().find((item) => item.messageId === messageId && item.event === event);
  const count = (messageId, event) => events().filter((item) => item.messageId === messageId && item.event === event).length;
  let app, first, second;

  async function crash() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return;
    const exited = once(app, "exit");
    app.kill("SIGKILL");
    await exited;
  }

  async function boot() {
    const mailbox = join(folder, "mailbox-" + randomUUID());
    mkdirSync(mailbox);
    app = spawn(executable, [workspace, "--recipe-mailbox=" + mailbox], {
      cwd: folder, env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"],
    });
    const main = await wait(() => readdirSync(mailbox)[0], "première fenêtre");
    first = connect(join(mailbox, main));
    await wait(async () => (await first.call("info")).trusted, "banc approuvé");
    await first.call("window/new");
    const extra = await wait(() => readdirSync(mailbox).find((name) => name !== main), "deuxième fenêtre");
    second = connect(join(mailbox, extra));
    assert.equal((await second.call("info")).root, canonical);
    assert.equal((await second.call("profile/list")).active, "recipe");
  }

  async function start() {
    const agent = provider === "codex-history" ? "codex" : agentName;
    await first.click('#agent-tabs [data-agent="' + agent + '"]');
    const form = JSON.stringify(agent === "codex" ? "#prompt-form" : "#" + agent + "-form");
    const visible = () => first.eval("document.querySelector(" + form + ")?.hidden===false");
    if (!await visible()) {
      const toggle = agent === "codex" ? "#toggle-codex" : "#" + agent + "-toggle";
      await wait(() => first.eval("!!document.querySelector(" + JSON.stringify(toggle + ":not([disabled])") + ")"), "démarrage agent");
      await first.click(toggle);
    }
    await wait(visible, "composeur " + provider);
  }

  function read(page = first) { return page.call("threads/store", { scope, operation: "read" }); }
  async function journal(id, page = first) {
    return (await read(page))?.groups[0].exchange.journal.find((entry) => entry.id === id);
  }

  async function enqueue(id) {
    for (let retry = 0; retry < 10; retry++) {
      const snapshot = await read(second);
      const group = snapshot?.groups[0] ?? structuredClone(emptyGroup);
      group.exchange.queue.push({ id, from, to, kind: "relay", text: id, at: Date.now() });
      const result = await second.call("threads/store", {
        scope, operation: "commit", revision: snapshot?.revision ?? 0, groups: [group],
      });
      if (result.conflict) continue;
      await second.eval("localStorage.setItem(" + JSON.stringify(revisionKey) + "," + JSON.stringify(String(result.revision)) + ")");
      return;
    }
    throw Error("Conflits de révision répétés");
  }

  async function checkDecisions() {
    const extra = { agent: "codex", id: "extra", alias: "FIL-3" };
    emptyGroup.members.push(extra);
    emptyGroup.exchange.ready.push(identity(extra));
    emptyGroup.coordinator = to;
    await second.click("#agents-hide");
    await enqueue("TEST-DECISIONS");
    const decisions = await wait(async () => {
      const items = (await read(second))?.groups[0]?.exchange.decisions;
      return items?.length === 7 && items;
    }, "cinq questions et deux fermetures");
    const chosen = decisions.find(item => item.topic === "test-3");
    assert.equal(chosen.from, to);
    const badge = n => second.eval("(()=>{const b=document.querySelector('#status-decisions');return b.getBoundingClientRect().width>0 && b.textContent.includes('(" + n + ")')})()");
    await wait(() => badge(7), "badge visible dans la fenêtre sans coordinateur");
    assert.equal(await second.eval("document.querySelector('#layout').classList.contains('agents-collapsed')"), true);
    await second.click("#status-decisions");
    await wait(() => second.eval("document.querySelectorAll('#thread-messages [data-decision] textarea').length===5"), "questions visibles");
    const rows = await second.eval("Array.from(document.querySelectorAll('#thread-messages [data-decision]'),c=>[c.dataset.decision,!!c.querySelector('textarea'),c.textContent.includes(c.dataset.decision.slice(0,8))])");
    assert.deepEqual(rows.map(row => row[1]), [true,true,true,true,true,false,false]);
    assert.ok(rows.every(row => row[2]));
    const field = "#thread-messages [data-decision='" + chosen.id + "'] textarea";
    await second.eval("(()=>{const f=document.querySelector(" + JSON.stringify(field) + "); f.value='Réponse fictive 3'; f.dispatchEvent(new Event('input',{bubbles:true})); f.form.requestSubmit()})()");
    await wait(() => badge(6), "décompte après réponse");
    await wait(async () => (await read())?.groups[0].exchange.journal.some(item =>
      item.kind === "decision" && item.to === to && item.decision?.id === chosen.id && item.phase === "completed"), "remise au coordinateur");
    const received = events().filter(item => item.event === "decision");
    assert.equal(received.length, 1);
    assert.equal(received[0].decisionId, chosen.id);
    assert.ok(received[0].questionBound && received[0].answerBound);
    await second.click("#thread-clear-decisions");
    await second.click("#thread-clear-decisions");
    await wait(async () => (await read()).groups[0].exchange.decisions.length === 6, "historique traité effacé");
    const remaining = (await read()).groups[0].exchange.decisions;
    assert.ok(remaining.every(item => !item.answer && item.id !== chosen.id));
    assert.equal(remaining.filter(item => item.closeTarget).length, 2);
    results.decisions = { initial: rows.length, replies: received.length, remaining: remaining.length, closures: 2 };
  }

  async function checkCodexHistory() {
    const cases = ["recent", "missing", "unavailable", "incomplete"];
    const threads = cases.map((name, index) => ({ agent: "codex", id: "fixture-" + name,
      title: "fixture-" + name, alias: "FIL-" + (index + 2) }));
    const journalEntries = threads.map(({ id }) => ({
      id, to: identity({ agent: "codex", id }), from, kind: "relay", text: "Contenu à retrouver pour " + id,
      target: id, at: Date.now(), phase: "uncertain", attemptId: id + "-attempt",
    }));
    const group = { ...emptyGroup, members: [sender, ...threads], exchange: { ...emptyGroup.exchange,
      ready: [from, ...threads.map(identity)], journal: journalEntries } };
    const committed = await second.call("threads/store", { scope, operation: "commit", revision: 0, groups: [group] });
    assert.equal(committed.revision, 1);
    const journalVisible = () => first.eval("document.getElementById('linked-threads').hidden===false");
    async function showJournal() {
      if (!await journalVisible()) await first.click("#agent-threads");
    }
    async function showConversation() {
      if (await journalVisible()) await first.click("#agent-threads");
    }
    const row = (id) => "Array.from(document.querySelectorAll('#thread-messages details')).find(x=>x.dataset.note===" +
      JSON.stringify(id) + ")";
    async function open(id) {
      await showJournal();
      await wait(() => first.eval("Boolean("+row(id)+")"), "remise visible " + id);
      await first.eval("(()=>{const row="+row(id)+";row.open=true;Array.from(row.querySelectorAll('button')).find(b=>b.textContent==='Ouvrir le fil').click()})()");
    }
    const active = () => first.eval("document.querySelector('#codex-sessions [aria-current=true]')?.textContent");
    const status = () => first.eval("document.getElementById('status').textContent");
    const conversationIncludes = (text) => first.eval("document.getElementById('conversation').textContent.includes(" +
      JSON.stringify(text) + ")");

    await open("fixture-recent");
    await wait(async () => await active() === "fixture-recent", "fil témoin sélectionné");
    await open("fixture-missing");
    const missingNotice = "Fil introuvable. Le message reste consultable dans le journal des échanges.";
    await wait(async () => await status() === missingNotice, "refus explicite du fil absent");
    assert.equal(await active(), "fixture-recent");
    results.missing = { notice: await status(), active: await active(), requested: "fixture-missing" };

    await open("fixture-unavailable");
    const temporaryNotice = "Historique temporairement indisponible.";
    await wait(async () => await status() === temporaryNotice &&
      await conversationIncludes("Réessayer l’historique"), "erreur temporaire d’historique avec action");
    assert.equal(await active(), "fixture-unavailable");
    await showConversation();
    await first.eval("Array.from(document.querySelectorAll('#conversation button')).find(b=>b.textContent==='Réessayer l’historique').click()");
    await wait(() => conversationIncludes("Historique chargé après réessai"), "réessai réussi");
    assert.equal(await conversationIncludes(temporaryNotice), false);
    assert.notEqual(await status(), temporaryNotice);
    results.unavailable = { notice: temporaryNotice, active: await active(), requested: "fixture-unavailable", retry: true };

    await open("fixture-incomplete");
    const incompleteNotice = "Historique incomplet.";
    await wait(async () => await active() === "fixture-incomplete" && await conversationIncludes(incompleteNotice) &&
      await first.eval("document.getElementById('older-messages').hidden===false"), "suite de l’historique accessible");
    await showConversation();
    await first.click("#older-messages");
    await wait(() => conversationIncludes("Page précédente chargée"), "page précédente chargée");
    assert.equal(await conversationIncludes(incompleteNotice), false);
    assert.equal(await first.eval("document.getElementById('older-messages').hidden"), true);
    results.incomplete = { notice: incompleteNotice, active: await active(), requested: "fixture-incomplete", moreHistory: true };

    await showJournal();
    await pause(12_000);
    for (const [name, expected] of cases.slice(1).map((name, index) => [name, journalEntries[index + 1]])) {
      assert.deepEqual(await journal(expected.id, second), expected);
      assert.equal(await first.eval(row(expected.id) + "?.textContent.includes(" + JSON.stringify(expected.text) + ")"), true);
      Object.assign(results[name], { phase: expected.phase, textPreserved: true });
    }
    const trace = events();
    assert.deepEqual(trace.filter(({ event }) => event === "thread/resume").map(({ sessionId }) => sessionId),
      ["fixture-recent", "fixture-unavailable", "fixture-incomplete"]);
    assert.equal(trace.filter(({ event, sessionId }) => event === "thread/turns/list" && sessionId === "fixture-unavailable").length, 2);
    assert.ok(trace.some(({ event, sessionId, cursor }) =>
      event === "thread/turns/list" && sessionId === "fixture-incomplete" && cursor === "remaining-page"));
    assert.equal(trace.filter(({ event }) => event === "turn/start" || event === "thread/start").length, 0);
    results.observationMs = 12_000;
    results.newPrompts = 0;
  }

  try {
    await boot();
    await start();
    if (provider === "decisions") {
      await checkDecisions();
      results.ok = true;
      return;
    }
    if (provider === "codex-history") {
      await checkCodexHistory();
      results.ok = true;
      return;
    }
    // Keep the durable reservation and stop before acquiring the delivery lock.
    await first.eval("(()=>{const request=navigator.locks.request.bind(navigator.locks);navigator.locks.request=(name,...args)=>String(name).includes(':delivery:') ? new Promise(()=>{}) : request(name,...args)})()");
    await enqueue(beforeId);
    const reserved = await wait(async () => {
      const entry = await journal(beforeId);
      return entry?.phase === "reserved" && entry;
    }, "réservation durable avant envoi");
    assert.equal(count(beforeId, "received"), 0);
    await crash();

    await boot();
    await start();
    const completed = await wait(async () => {
      const entry = await journal(beforeId);
      return entry?.phase === "completed" && entry;
    }, "reprise de la remise non envoyée");
    assert.notEqual(completed.attemptId, reserved.attemptId);
    assert.equal(completed.previousAttempts[0].attemptId, reserved.attemptId);
    assert.equal(count(beforeId, "received"), 1);
    assert.equal(count(beforeId, "executed"), 1);
    const recovered = findEvent(beforeId, "executed");
    assert.equal(recovered.attemptId, completed.attemptId);
    assert.equal(recovered.sessionId, member.id);
    results.before = { ok: true, messageId: beforeId, reserved: reserved.attemptId, delivered: completed.attemptId, executions: 1 };

    await enqueue(afterId);
    const accepted = await wait(() => findEvent(afterId, "accepted"), "acceptation par le simulateur");
    const stale = await wait(() => findEvent(afterId, "late-ack"), "accusé du tour précédent");
    assert.equal(stale.previousTurn, recovered.turn);
    assert.notEqual(stale.turn, stale.previousTurn);
    await pause(1_200);
    const pending = await journal(afterId, second);
    assert.equal(pending.phase, "submitting");
    assert.equal(pending.delivered, undefined);
    assert.equal(pending.reply, undefined);
    assert.equal(pending.attemptId, accepted.attemptId);
    results.stale = { ok: true, previousTurn: stale.previousTurn, currentTurn: stale.turn, state: pending.phase };
    await crash();

    await boot();
    await start();
    const uncertain = await wait(async () => {
      const entry = await journal(afterId, second);
      return entry?.phase === "uncertain" && entry;
    }, "remise à vérifier après redémarrage");
    assert.equal(uncertain.attemptId, accepted.attemptId);
    assert.equal(uncertain.to, to);
    assert.equal(uncertain.text, afterId);
    await first.click("#agent-threads");
    await wait(() => first.eval("Array.from(document.querySelectorAll('#thread-messages details')).some(row=>row.dataset.note===" +
      JSON.stringify(afterId) + "&&row.textContent.includes('Remise à vérifier'))"), "demande de vérification visible");
    await pause(12_000);
    assert.equal((await journal(afterId)).phase, "uncertain");
    assert.equal((await read(second)).groups[0].exchange.queue.some(({ id }) => id === afterId), false);
    assert.equal(count(afterId, "received"), 1);
    assert.equal(count(afterId, "executed"), 1);
    assert.equal(events().some(({ event }) => ["unexpected-prompt", "turn/start", "thread/start"].includes(event)), false);
    results.after = { ok: true, messageId: afterId, attemptId: uncertain.attemptId, executions: 1,
      phase: uncertain.phase, visible: true, observationMs: 12_000 };
    results.ok = true;
  } catch (error) {
    results.ok = false;
    results.error = error.message;
    results.messages = events();
  } finally {
    await crash();
  }
}

for (const provider of providers) {
  const result = {};
  if (provider === "codex-history") matrix.codexHistory = result;
  else matrix.providers[provider] = result;
  await run(provider, result);
  console.log(provider, JSON.stringify(result));
  writeFileSync(matrixPath, JSON.stringify(matrix, null, 2));
}
if (Object.values(matrix.providers).some(({ ok }) => !ok) || matrix.codexHistory?.ok === false) process.exitCode = 1;
