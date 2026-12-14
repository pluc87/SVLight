export const CAMPAIGN_PROFILES = {
  smoke: {
    id: "smoke",
    label: "Test court fonctionnel (validation rapide des protocoles et incidents)",
    durationSec: 15,
    longRun: false,
    threadCount: 10,
    agents: ["codex", "claude", "vibe", "opencode", "zcode"],
    sampleIntervalMs: 1000,
    postStopWaitSec: 0.5,
    phases: [
      { id: "protocol-matrix", label: "Matrice 5 agents (streaming progressif + accusés)" },
      { id: "slot-limits", label: "Limite 10 emplacements par fenêtre + refus 11e + 2e fenêtre" },
      { id: "concurrency", label: "Messages simultanés sur 10 fils (1 coordinateur + 9 exécutants)" },
      { id: "approvals", label: "Demandes d’autorisation (accepter, refuser, annuler)" },
      { id: "cancellation", label: "Arrêts propres en cours de réponse" },
      { id: "silent-queue", label: "Tour silencieux prolongé + 3 messages en file sans réveil concurrent" },
      { id: "crash-resume", label: "Coupures brutales avant/après acceptation + reprise historique sans doublon" },
      { id: "auth-loss", label: "Perte de connexion et authentification expirée" },
      { id: "file-edit", label: "Écriture isolée dans dépôt temporaire + contrôle brouillon local" },
    ],
  },

  "20m": {
    id: "20m",
    label: "Palier 20 minutes (montée de 2 à 10 fils, changements d’onglet, contrôle pertes/doublons/orphelins)",
    durationSec: 20 * 60,
    longRun: true,
    threadCount: 10,
    rampSchedule: [
      { atSec: 0, activeThreads: 2 },
      { atSec: 5 * 60, activeThreads: 10 },
    ],
    agents: ["codex", "claude", "vibe", "opencode", "zcode"],
    sampleIntervalMs: 1000,
    postStopWaitSec: 10,
    cadenceMs: 8000,
    scheduledEvents: [
      { atSec: 2 * 60, kind: "approval", label: "T+2 min : demande d’autorisation" },
      { atSec: 6 * 60, kind: "tab_switch", label: "T+6 min : lecture d’historique pendant un tour actif" },
      { atSec: 10 * 60, kind: "cancel", label: "T+10 min : arrêt propre en cours de flux" },
      { atSec: 14 * 60, kind: "crash_after_accept", label: "T+14 min : coupure brutale après acceptation et reprise" },
    ],
  },

  "2h": {
    id: "2h",
    label: "Palier 2 heures (1h Codex 10 fils + 1h série mixte 2 fils par outil)",
    durationSec: 2 * 3600,
    longRun: true,
    threadCount: 10,
    stages: [
      {
        id: "codex-only",
        durationSec: 3600,
        threads: Array.from({ length: 10 }, (_, i) => ({ alias: `FIL-${i + 1}`, agent: "codex" })),
      },
      {
        id: "mixed-5-tools",
        durationSec: 3600,
        threads: [
          { alias: "FIL-1", agent: "codex" },
          { alias: "FIL-2", agent: "codex" },
          { alias: "FIL-3", agent: "claude" },
          { alias: "FIL-4", agent: "claude" },
          { alias: "FIL-5", agent: "vibe" },
          { alias: "FIL-6", agent: "vibe" },
          { alias: "FIL-7", agent: "opencode" },
          { alias: "FIL-8", agent: "opencode" },
          { alias: "FIL-9", agent: "zcode" },
          { alias: "FIL-10", agent: "zcode" },
        ],
      },
    ],
    sampleIntervalMs: 1000,
    postStopWaitSec: 30,
    cadenceMs: 12_000,
    scheduledEvents: [
      { atSec: 15 * 60, kind: "approval", label: "T+15 min : autorisation en série Codex" },
      { atSec: 35 * 60, kind: "silent_turn", label: "T+35 min : tour silencieux prolongé" },
      { atSec: 50 * 60, kind: "cancel", label: "T+50 min : annulation en cours de flux" },
      { atSec: 75 * 60, kind: "auth_expiry", label: "T+75 min : expiration d’authentification en série mixte" },
      { atSec: 100 * 60, kind: "crash_mid_stream", label: "T+100 min : coupure brutale en cours de flux et reprise" },
    ],
  },

  "8h-steady": {
    id: "8h-steady",
    label: "Nuit 8 heures sans redémarrage (1 coordinateur + 9 exécutants, relecture à H+6, dérive mémoire H+1 vs H+7)",
    durationSec: 8 * 3600,
    longRun: true,
    threadCount: 10,
    agents: ["codex", "claude", "vibe", "opencode", "zcode"],
    sampleIntervalMs: 1000,
    postStopWaitSec: 5 * 60,
    cadenceMs: 15_000,
    driftWindows: {
      windowA: { startSec: 3600, endSec: 4500 },
      windowB: { startSec: 7 * 3600, endSec: 7 * 3600 + 900 },
      thresholdPct: 10,
    },
    scheduledEvents: [
      { atSec: 0, kind: "open_ten_threads", label: "H+0 : 1 coordinateur + 9 exécutants" },
      { atSec: 6 * 3600, kind: "mission_review", label: "H+6 : relecture de mission (Tâches auto activé)" },
      { atSec: 8 * 3600, kind: "graceful_shutdown", label: "H+8 : arrêt propre et vérification après 5 min" },
    ],
  },

  "8h-chaos": {
    id: "8h-chaos",
    label: "Nuit 8 heures avec programme d’incidents (tableau 5.2 du plan bêta Windows)",
    durationSec: 8 * 3600,
    longRun: true,
    threadCount: 10,
    agents: ["codex", "claude", "vibe", "opencode", "zcode"],
    sampleIntervalMs: 1000,
    postStopWaitSec: 5 * 60,
    cadenceMs: 15_000,
    driftWindows: {
      windowA: { startSec: 3600, endSec: 4500 },
      windowB: { startSec: 7 * 3600, endSec: 7 * 3600 + 900 },
      thresholdPct: 10,
    },
    scheduledEvents: [
      { atSec: 0, kind: "h0_mixed_payloads", label: "H+0 : 10 fils actifs, texte/tableaux/commandes/pièces jointes fictives" },
      { atSec: 1 * 3600, kind: "h1_silent_turn_and_queue", label: "H+1 : calcul silencieux 2h + 3 messages mis en file sans réveil concurrent" },
      { atSec: 2 * 3600, kind: "h2_crash_after_accept_and_auth", label: "H+2 : arrêt brutal après acceptation + connexion expirée" },
      { atSec: 3 * 3600, kind: "h3_file_edits_and_draft", label: "H+3 : modifications de fichiers distincts + préservation brouillon local" },
      { atSec: 4 * 3600, kind: "h4_suspend_and_restart", label: "H+4 : veille, réveil, fermeture fenêtre et redémarrage pendant envoi" },
      { atSec: 5 * 3600, kind: "h5_decision_revisions", label: "H+5 : révision de question, retrait et réponse parallèle 2e fenêtre" },
      { atSec: 6 * 3600, kind: "h6_mission_review_auto_tasks", label: "H+6 : échéance du relecteur avec Tâches auto activé (tâche en attente)" },
      { atSec: 7 * 3600, kind: "h7_pair_throttle_and_busy_close", label: "H+7 : relais répétés sur une paire + protection fermeture fil occupé" },
      { atSec: 8 * 3600, kind: "h8_stop_reconcile_post_measure", label: "H+8 : arrêt complet, rapprochement des ID et mesure à +5 min" },
    ],
  },

  "24h": {
    id: "24h",
    label: "Campagne candidate 24 heures (3 cycles de 8 heures avec veille, reprises et fermetures contrôlées)",
    durationSec: 24 * 3600,
    longRun: true,
    threadCount: 10,
    agents: ["codex", "claude", "vibe", "opencode", "zcode"],
    sampleIntervalMs: 1000,
    postStopWaitSec: 5 * 60,
    cadenceMs: 20_000,
    driftWindows: {
      windowA: { startSec: 3600, endSec: 4500 },
      windowB: { startSec: 23 * 3600, endSec: 23 * 3600 + 900 },
      thresholdPct: 10,
    },
    scheduledEvents: [
      { atSec: 0, kind: "cycle_1_steady", label: "Cycle 1 (0h–8h) : charge continue" },
      { atSec: 8 * 3600, kind: "cycle_2_chaos", label: "Cycle 2 (8h–16h) : programme d’incidents et reprises" },
      { atSec: 16 * 3600, kind: "cycle_3_suspend_restart", label: "Cycle 3 (16h–24h) : veilles, fermetures contrôlées et vérification finale" },
      { atSec: 24 * 3600, kind: "graceful_shutdown", label: "H+24 : arrêt complet et contrôle final" },
    ],
  },
};

export function resolveCampaign(name, overrides = {}) {
  const base = CAMPAIGN_PROFILES[name];
  if (!base) {
    throw new Error(
      `Campagne inconnue « ${name} ». Profils disponibles : ${Object.keys(CAMPAIGN_PROFILES).join(", ")}.`
    );
  }
  const timeScale = Math.max(1, Number(overrides.timeScale) || 1);
  const scaledDurationSec =
    overrides.durationSec !== undefined && overrides.durationSec !== null
      ? Number(overrides.durationSec)
      : Math.max(1, Math.round(base.durationSec / timeScale));

  const scaledEvents = (base.scheduledEvents || []).map((ev) => ({
    ...ev,
    atSec: Number((ev.atSec / timeScale).toFixed(3)),
  }));

  return {
    ...base,
    timeScale,
    effectiveDurationSec: scaledDurationSec,
    effectivePostStopWaitSec:
      overrides.postStopWaitSec !== undefined
        ? Number(overrides.postStopWaitSec)
        : Math.max(0.2, Number((base.postStopWaitSec / timeScale).toFixed(3))),
    effectiveCadenceMs: Math.max(
      100,
      Math.round((base.cadenceMs || 1000) / Math.min(timeScale, 200))
    ),
    scheduledEvents: scaledEvents,
  };
}
