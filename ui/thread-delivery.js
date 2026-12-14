import { t } from "./i18n.js";

export const queueLimit = 150;
export const running = (exchange) => Array.isArray(exchange.inFlight) ? exchange.inFlight :
  exchange.inFlight ? [exchange.inFlight] : [];

const statuses = {
  busy: ["Agent occupé", "Agent busy"],
  stopped: ["Processus arrêté", "Process stopped"],
  disconnected: ["Agent déconnecté", "Agent disconnected"],
  authentication: ["Connexion requise", "Sign-in required"],
  limit: ["Limite d’agents atteinte", "Agent limit reached"],
  restricted: ["Dossier sans confiance", "Untrusted workspace"],
  elsewhere: ["Écriture en cours dans une autre fenêtre", "Writing in another window"],
  unavailable: ["Fil indisponible", "Thread unavailable"],
  uncertain: ["Remise à vérifier", "Delivery needs verification"],
  changed: ["Le groupe ou le destinataire a changé", "Group or recipient changed"],
  interrupted: ["Tour interrompu", "Turn interrupted"],
};

export function deliveryStatus(code) {
  return statuses[code] ? t(...statuses[code]) : "";
}

export function pruneJournal(exchange) {
  const recent = new Set(exchange.journal.slice(-50));
  exchange.journal = exchange.journal.filter((entry) => recent.has(entry) ||
    running(exchange).includes(entry.id) || needsResolution(entry));
}

export const pendingCount = (exchange) => exchange.queue.length + running(exchange).length;
export const needsResolution = (entry) => !entry.retried &&
  !entry.verified && ["uncertain", "interrupted", "failed"].includes(entry.phase);

export function setPhase(entry, phase, now) {
  entry.phase = phase;
  entry.lastEvent = now;
}

export function releaseAttempt(exchange, entry) {
  const remaining = running(exchange).filter((id) => id !== entry.id);
  if (remaining.length) exchange.inFlight = remaining;
  else delete exchange.inFlight;
}

export function queuedAgain(entry, block, now, retryAt, outcome) {
  const { id, to, kind, from, text, decision, workerRequest, queuedAt, at, attempt,
    attemptId, phase, lastEvent, turnId, previousAttempts = [] } = entry;
  const history = attemptId ? [...previousAttempts.slice(-7),
    { attemptId, phase: outcome ?? phase, at: lastEvent ?? at, turnId, block }] : previousAttempts;
  return { id, to, kind, from, text, decision, workerRequest, at: queuedAt ?? at,
    ...(entry.repeatApproved && outcome === "not_submitted" && { repeatApproved: true }),
    ...(entry.limitApproved && outcome === "not_submitted" && { limitApproved: true }),
    attempt, previousAttempts: history, block, lastEvent: now, retryAt };
}

export function requeueAttempt(exchange, entry, block, now, retryAt) {
  releaseAttempt(exchange, entry);
  exchange.journal = exchange.journal.filter((item) => item !== entry);
  exchange.queue.unshift(queuedAgain(entry, block, now, retryAt, "not_submitted"));
}

export function recoverAttempts(exchange, holdsAttempt, now) {
  let changed = false;
  for (const id of running(exchange)) {
    const entry = exchange.journal.find((item) => item.id === id);
    if (entry && holdsAttempt(entry)) continue;
    changed = true;
    if (entry?.phase === "reserved" && pendingCount(exchange) <= queueLimit) {
      requeueAttempt(exchange, entry, undefined, now);
    } else if (entry) {
      releaseAttempt(exchange, entry);
      setPhase(entry, entry.phase === "accepted" && entry.delivered && entry.evidence ? "interrupted" : "uncertain", now);
      entry.error = "Le suivi de la tentative a été interrompu.";
    } else releaseAttempt(exchange, { id });
  }
  return changed;
}

export function migrateGroups(groups, now = Date.now()) {
  for (const group of groups) {
    const exchange = group.exchange;
    if (!exchange) continue;
    recoverAttempts(exchange, () => false, now);
    for (const entry of exchange.journal) {
      if (!entry.phase && entry.error && entry.reply === undefined && !entry.retried) {
        setPhase(entry, "uncertain", entry.at ?? now);
      }
    }
  }
  return groups;
}

// The old build ignores delivery phases. Park actionable messages in its journal,
// while retaining the original bytes separately for inspection or recovery.
export function rollbackGroups(groups) {
  return groups.map((group) => {
    if (!group.exchange) return group;
    const { queue, journal, inFlight: _inFlight, ...exchange } = group.exchange;
    const parked = (entry) => ({
      ...entry, error: entry.error || "Remise suspendue lors du retour arrière.", retried: true,
    });
    const { taskCoordinator: _taskCoordinator, reviewer, ...legacy } = group;
    return { ...legacy, ...(reviewer && { reviewer: { ...reviewer, mode: "off" } }),
      exchange: { ...exchange, paused: "user", queue: [], timers: {},
      journal: [...journal.map((entry) => needsResolution(entry) || running(group.exchange).includes(entry.id) ?
        parked(entry) : entry), ...queue.map(parked)] } };
  });
}
