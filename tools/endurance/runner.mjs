#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CAMPAIGN_PROFILES, resolveCampaign } from "./lib/campaigns.mjs";
import {
  createMetricsCollector,
  reconcileIntegrity,
} from "./lib/metrics-interface.mjs";
import { findOrphanProcesses } from "./lib/process-sampler.mjs";
import {
  AgentSlotPool,
  SimulatedAgentClient,
  extractEnduranceAcks,
  linkedMessageMarker,
} from "./lib/protocol-clients.mjs";
import { createTempSandbox } from "./lib/sandbox.mjs";
import { readAuditJournal, reconcilePlanWithJournal, ACCEPT_EVENTS } from "./lib/verify.mjs";
import { createRng, sleep } from "./simulators/sim-engine.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function buildPrompt(messageId, attemptId, directive = {}, body = "Message d’endurance déterministe.") {
  const tag = JSON.stringify({ id: messageId, attemptId, ...directive });
  return [
    "SVLight · échange entre agents · endurance",
    "",
    linkedMessageMarker(messageId, attemptId),
    "",
    `${body} [SIM:${tag}]`,
  ].join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    campaign: "smoke",
    seed: 13122026,
    timeScale: 1,
    durationSec: null,
    outputDir: null,
    keepSandbox: false,
    dryRun: false,
    confirmLongRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--campaign" && argv[i + 1]) opts.campaign = argv[++i];
    else if (arg === "--seed" && argv[i + 1]) opts.seed = Number(argv[++i]) || argv[i];
    else if (arg === "--time-scale" && argv[i + 1]) opts.timeScale = Number(argv[++i]);
    else if (arg === "--duration-sec" && argv[i + 1]) opts.durationSec = Number(argv[++i]);
    else if (arg === "--output-dir" && argv[i + 1]) opts.outputDir = argv[++i];
    else if (arg === "--keep-sandbox") opts.keepSandbox = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--confirm-long-run") opts.confirmLongRun = true;
    else if (arg === "--json") opts.json = true;
    else throw new Error(`Argument inconnu : ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`Pilote d’endurance déterministe SVLight (agents simulés uniquement)

Usage :
  node tools/endurance/runner.mjs [options]

Options :
  --campaign <nom>     Profil : ${Object.keys(CAMPAIGN_PROFILES).join(", ")} (défaut : smoke)
  --seed <graine>      Graine déterministe (défaut : 13122026)
  --time-scale <n>     Facteur d’accélération temporelle (défaut : 1)
  --duration-sec <s>   Durée maximale en secondes (surcharge le profil)
  --output-dir <dir>   Dossier de sortie pour report.json, telemetry.ndjson et resource-samples.ndjson
  --keep-sandbox       Conserve le dépôt et le profil temporaires après exécution
  --dry-run            Affiche le plan résolu sans lancer aucun processus
  --confirm-long-run   Requis si la durée effective dépasse 60 secondes
  --json               Affiche le rapport JSON svlight.metrics.v1 sur stdout
  -h, --help           Affiche cette aide
`);
}

export async function runEnduranceCampaign(rawOptions = {}) {
  const campaign = resolveCampaign(rawOptions.campaign || "smoke", {
    timeScale: rawOptions.timeScale,
    durationSec: rawOptions.durationSec,
    postStopWaitSec: rawOptions.postStopWaitSec,
  });

  if (rawOptions.dryRun) {
    return { dryRun: true, campaign, seed: rawOptions.seed ?? 13122026 };
  }

  if (campaign.effectiveDurationSec > 60 && !rawOptions.confirmLongRun) {
    throw new Error(
      `Sécurité : la campagne « ${campaign.id} » dure ${campaign.effectiveDurationSec} s (> 60 s). ` +
        `Ajoute --confirm-long-run pour lancer une campagne longue, ou utilise --campaign smoke / --time-scale.`
    );
  }

  const seed = rawOptions.seed ?? 13122026;
  const rng = createRng(seed);
  const sandbox = createTempSandbox({
    outputDir: rawOptions.outputDir,
    keepSandbox: rawOptions.keepSandbox,
    includeSecondary: true,
    includeSynthetic: campaign.id !== "smoke",
    seed,
  });

  const collector = createMetricsCollector({
    suite: "endurance",
    scenario: campaign.id,
    campaignProfile: campaign.id,
    repoRoot: REPO_ROOT,
    outputDir: rawOptions.outputDir ? resolve(rawOptions.outputDir) : sandbox.outputDir,
    seed,
    config: {
      campaign: campaign.id,
      target: "simulated-cli-harness",
      resourceSampleScope: "driver-and-simulators-only",
      effectiveDurationSec: campaign.effectiveDurationSec,
      timeScale: campaign.timeScale,
      threadCount: campaign.threadCount,
    },
  });

  const trackedPids = new Set();
  const categoryByPid = new Map([[process.pid, "editor"]]);
  const liveClients = new Set();
  const expected = [];
  const observed = [];
  const journalPlan = [];
  const scenarioChecks = [];
  let messageSeq = 0;

  const registerPid = (pid) => {
    if (Number.isInteger(pid) && pid > 0) {
      trackedPids.add(pid);
      categoryByPid.set(pid, "cli");
    }
  };

  const nextIds = (prefix) => {
    const n = ++messageSeq;
    return {
      messageId: `${prefix}-m${String(n).padStart(4, "0")}`,
      attemptId: `att-${n}-1`,
    };
  };

  async function spawnClient(agent, slotPool, extraEnv = {}, opts = {}) {
    const client = new SimulatedAgentClient({
      agent,
      cwd: opts.cwd || sandbox.primaryRepo,
      env: sandbox.agentEnv(extraEnv),
      slotPool,
      onPid: registerPid,
      approvalHandler: opts.approvalHandler,
      onDisconnect: opts.onDisconnect,
    });
    await client.start();
    liveClients.add(client);
    return client;
  }

  async function closeClient(client) {
    if (!client) return;
    liveClients.delete(client);
    await client.close();
  }

  async function trackedSend({
    client,
    threadAlias,
    directive = {},
    prefix = "msg",
    messageId: explicitMessageId = null,
    attemptId: explicitAttemptId = null,
    allowedStatuses = ["completed"],
    expectExecutions = 1,
    expectOutcome = "completed",
    body = "Travail simulé déterministe.",
    timeoutMs = 30_000,
    expectThrow = false,
    skipClientExpected = false,
  }) {
    const generated = explicitMessageId ? null : nextIds(prefix);
    const messageId = explicitMessageId || generated.messageId;
    const attemptId = explicitAttemptId || generated?.attemptId || `att-${++messageSeq}-1`;

    const expectedEntry = {
      messageId,
      attemptId,
      turnId: null,
      requireAttemptId: true,
      requireTurnId: true,
      threadAlias,
      agent: client.agent,
      allowedStatuses,
    };
    if (!skipClientExpected) expected.push(expectedEntry);

    journalPlan.push({
      messageId,
      attemptId,
      agent: client.agent,
      threadAlias,
      sessionId: client.sessionId,
      expectExecutions,
      expectOutcome,
    });

    collector.recordTransition({
      messageId,
      attemptId,
      threadAlias,
      agent: client.agent,
      fromPhase: "queued",
      toPhase: "submitting",
    });

    const promptText = buildPrompt(messageId, attemptId, directive, body);
    const startedAtMs = Date.now();
    try {
      const result = await client.sendPrompt(promptText, {
        timeoutMs,
        onAccepted: ({ turnId }) => {
          if (turnId) expectedEntry.turnId = turnId;
          collector.recordTransition({
            messageId,
            attemptId,
            turnId,
            threadAlias,
            agent: client.agent,
            fromPhase: "submitting",
            toPhase: "accepted",
          });
        },
        onFirstChunk: (ms) => {
          collector.recordInteraction({
            kind: "first_chunk",
            durationMs: ms,
            agent: client.agent,
            threadAlias,
          });
        },
      });
      const endedAtMs = Date.now();
      if (result.turnId && !expectedEntry.turnId) {
        expectedEntry.turnId = result.turnId;
      }

      const acks = extractEnduranceAcks(result.text);
      const bytes = Buffer.byteLength(result.text || "", "utf8");
      collector.recordTransition({
        messageId,
        attemptId,
        turnId: result.turnId,
        threadAlias,
        agent: client.agent,
        fromPhase: "accepted",
        toPhase: result.status,
        bytes,
        durationMs: result.durationMs,
      });
      collector.recordInteraction({
        kind: "turn_complete",
        durationMs: result.durationMs,
        agent: client.agent,
        threadAlias,
      });

      const finalStatus =
        result.status === "auth_required"
          ? "failed_expected"
          : result.status === "completed" && directive.approval?.expectDecline
            ? "declined"
            : result.status;

      if (finalStatus === "completed" && acks.length > 0) {
        for (const ack of acks) {
          observed.push({
            messageId: ack.id,
            attemptId: ack.attemptId,
            turnId: ack.turnId || result.turnId,
            threadAlias,
            agent: client.agent,
            status: finalStatus,
            executed: true,
          });
        }
      } else {
        observed.push({
          messageId,
          attemptId,
          turnId: result.turnId,
          threadAlias,
          agent: client.agent,
          status: finalStatus,
          executed: finalStatus === "completed",
        });
      }

      return { messageId, attemptId, result, acks, startedAtMs, endedAtMs };
    } catch (err) {
      collector.recordTransition({
        messageId,
        attemptId,
        threadAlias,
        agent: client.agent,
        fromPhase: "submitting",
        toPhase: expectThrow ? "interrupted" : "failed",
        errorCode: expectThrow ? "expected_fault" : "rpc_error",
      });
      if (!expectThrow) throw err;
      return { messageId, attemptId, error: err, startedAtMs, endedAtMs: Date.now() };
    }
  }

  const samplerPromise = collector.startSampling({
    intervalMs: campaign.sampleIntervalMs || 1000,
    getTargets: () => ({
      pids: [process.pid, ...liveClients].map((item) => (typeof item === "number" ? item : item.pid)).filter(Boolean),
      categoryByPid,
    }),
  });

  try {
    await samplerPromise;

    await runCoreVerificationSuite({
      sandbox,
      collector,
      spawnClient,
      closeClient,
      trackedSend,
      observed,
      scenarioChecks,
    });

    if (campaign.id !== "smoke") {
      await runSustainedCampaignLoop({
        campaign,
        rng,
        collector,
        spawnClient,
        closeClient,
        trackedSend,
        observed,
        scenarioChecks,
      });
    }

    await Promise.all([...liveClients].map((c) => closeClient(c)));

    await sleep(Math.min(5000, Math.round(campaign.effectivePostStopWaitSec * 1000)));
    await collector.sampleNow({
      pids: [process.pid, ...trackedPids],
      categoryByPid,
    });

    const orphanPids = findOrphanProcesses([...trackedPids]);
    const clientIntegrity = reconcileIntegrity({
      expected,
      observed,
      trackedPids: [...trackedPids],
      orphanPids,
    });

    // Independent ground-truth reconciliation against the simulators' own audit journal.
    const auditJournal = readAuditJournal(sandbox.simAuditFile);
    const journalIntegrity = reconcilePlanWithJournal({
      plan: journalPlan,
      journal: auditJournal,
      trackedPids: [...trackedPids],
    });

    const failedChecks = scenarioChecks.filter((c) => !c.passed);
    const passed = clientIntegrity.passed && journalIntegrity.passed && failedChecks.length === 0;

    const report = collector.finalize({
      integrity: {
        ...clientIntegrity,
        passed,
        journalVerification: journalIntegrity,
        scenarioChecks,
      },
      driftOptions: campaign.driftWindows || {},
      notes: [
        `Campagne ${campaign.id} exécutée en mode harnais protocole (agents simulés uniquement, sans binaire SVLight).`,
        `Les relevés de ressources de ce rapport mesurent le pilote Node et les simulateurs, pas la mémoire de svlight.exe.`,
        `Vérification croisée : client (${clientIntegrity.passed ? "OK" : "KO"}) et journal indépendant des simulateurs (${journalIntegrity.passed ? "OK" : "KO"}).`,
        `Processus enfants suivis : ${trackedPids.size}, orphelins restants : ${orphanPids.length}.`,
      ],
    });

    return report;
  } finally {
    collector.stopSampling();
    await Promise.allSettled([...liveClients].map((c) => c.killAbrupt()));
    liveClients.clear();
    sandbox.cleanup();
  }
}

async function runCoreVerificationSuite({
  sandbox,
  collector,
  spawnClient,
  closeClient,
  trackedSend,
  observed,
  scenarioChecks,
}) {
  // --- A. Protocol matrix: progressive streaming on all 5 agents ---
  {
    const pool = new AgentSlotPool(10);
    const agents = ["codex", "claude", "vibe", "opencode", "zcode"];
    let streamedOk = true;
    for (const agent of agents) {
      const client = await spawnClient(agent, pool);
      await client.openSession();
      const { result, acks } = await trackedSend({
        client,
        threadAlias: `MATRIX-${agent.toUpperCase()}`,
        prefix: `stream-${agent}`,
        directive: { chunks: 4, chunkDelayMs: 5 },
      });
      if (result.chunks.length < 4 || acks.length !== 1) streamedOk = false;
      await closeClient(client);
    }
    scenarioChecks.push({
      id: "protocol-matrix",
      passed: streamedOk,
      detail: "Streaming progressif (4 morceaux + accusé) vérifié sur Codex, Claude ACP, Vibe ACP, OpenCode ACP et ZCode.",
    });
  }

  // --- B. Slot limits (10 per window, 11th rejected, 2nd window accepted) + overlapping 10 concurrent turns ---
  {
    const win1Pool = new AgentSlotPool(10);
    const win2Pool = new AgentSlotPool(10);
    const fleetAgents = [
      "codex", "codex", "claude", "claude", "vibe",
      "vibe", "opencode", "opencode", "zcode", "zcode",
    ];
    const clients = [];
    for (let i = 0; i < fleetAgents.length; i++) {
      const c = await spawnClient(fleetAgents[i], win1Pool);
      await c.openSession();
      clients.push({ alias: `FIL-${i + 1}`, client: c });
    }

    let eleventhRefused = false;
    try {
      await spawnClient("codex", win1Pool);
    } catch (err) {
      eleventhRefused = /limite de 10 agents/i.test(err.message);
    }

    const secondWindowClient = await spawnClient("codex", win2Pool, {}, { cwd: sandbox.secondaryRepo });
    await secondWindowClient.openSession();

    // Use 5 chunks x 35 ms so all 10+1 turns genuinely overlap in wall-clock time.
    const concurrentRuns = [
      ...clients.map(({ alias, client }) =>
        trackedSend({
          client,
          threadAlias: alias,
          prefix: "conc",
          directive: { chunks: 5, chunkDelayMs: 35 },
        })
      ),
      trackedSend({
        client: secondWindowClient,
        threadAlias: "WIN2-FIL-1",
        prefix: "win2",
        directive: { chunks: 5, chunkDelayMs: 35 },
      }),
    ];
    const results = await Promise.all(concurrentRuns);
    const allCompleted = results.every((r) => r.result?.status === "completed" && r.acks.length === 1);
    const latestStart = Math.max(...results.map((r) => r.startedAtMs));
    const earliestEnd = Math.min(...results.map((r) => r.endedAtMs));
    const realOverlapMs = earliestEnd - latestStart;

    await Promise.all([...clients.map((c) => closeClient(c.client)), closeClient(secondWindowClient)]);

    scenarioChecks.push({
      id: "slot-limits-and-concurrency",
      passed: eleventhRefused && allCompleted && realOverlapMs > 0 && win1Pool.active === 0 && win2Pool.active === 0,
      detail: `11e fil refusé=${eleventhRefused}, 10+1 tours simultanés achevés=${allCompleted}, chevauchement réel=${realOverlapMs}ms.`,
    });
  }

  // --- C. Approvals (accept / decline / cancel) across Codex, ACP, ZCode ---
  {
    const pool = new AgentSlotPool(10);
    let approvalsOk = true;
    const cases = [
      { agent: "codex", choice: "accept", expectToken: "[APPROVAL_ACCEPT]", allowedStatuses: ["completed"], expectOutcome: "completed" },
      { agent: "codex", choice: "decline", expectToken: "[APPROVAL_DECLINED]", allowedStatuses: ["completed", "declined"], expectOutcome: "completed" },
      { agent: "claude", choice: "allow_once", expectToken: "[APPROVAL_ALLOW_ONCE]", allowedStatuses: ["completed"], expectOutcome: "completed" },
      { agent: "vibe", choice: "cancel", expectToken: null, allowedStatuses: ["interrupted"], expectOutcome: "interrupted" },
      { agent: "zcode", choice: "allow", expectToken: "[APPROVAL_ALLOW]", allowedStatuses: ["completed"], expectOutcome: "completed" },
    ];
    for (const testCase of cases) {
      const client = await spawnClient(testCase.agent, pool, {}, {
        approvalHandler: () => testCase.choice,
      });
      await client.openSession();
      const { result } = await trackedSend({
        client,
        threadAlias: `APPROVAL-${testCase.agent.toUpperCase()}`,
        prefix: "appr",
        allowedStatuses: testCase.allowedStatuses,
        expectOutcome: testCase.expectOutcome,
        directive: {
          chunks: 2,
          chunkDelayMs: 5,
          approval: { kind: "command", command: "node --test" },
        },
      });
      if (client.approvalsSeen.length !== 1) approvalsOk = false;
      if (testCase.expectToken && !result.text.includes(testCase.expectToken)) approvalsOk = false;
      if (!testCase.expectToken && result.status !== "interrupted") approvalsOk = false;
      await closeClient(client);
    }
    scenarioChecks.push({
      id: "approvals",
      passed: approvalsOk,
      detail: "Autorisations acceptées, refusées et annulées vérifiées sur Codex (marqueur inclus), ACP et ZCode.",
    });
  }

  // --- D. Clean stop / cancellation mid-stream ---
  {
    const pool = new AgentSlotPool(10);
    let cancelOk = true;
    for (const agent of ["codex", "claude", "zcode"]) {
      const client = await spawnClient(agent, pool);
      await client.openSession();
      const promptPromise = trackedSend({
        client,
        threadAlias: `CANCEL-${agent.toUpperCase()}`,
        prefix: "cancel",
        allowedStatuses: ["interrupted"],
        expectOutcome: "interrupted",
        directive: { chunks: 25, chunkDelayMs: 30 },
      });
      await sleep(75);
      await client.cancel();
      const { result } = await promptPromise;
      if (result.status !== "interrupted") cancelOk = false;
      await closeClient(client);
    }
    scenarioChecks.push({
      id: "cancellation",
      passed: cancelOk,
      detail: "Arrêts propres en cours de réponse vérifiés sur Codex, ACP et ZCode.",
    });
  }

  // --- E. Même fil pendant un tour silencieux : le simulateur lui-même refuse un tour concurrent ---
  {
    const pool = new AgentSlotPool(10);
    const client = await spawnClient("codex", pool);
    await client.openSession();
    const sessionId = client.sessionId;

    const silentPromise = trackedSend({
      client,
      threadAlias: "SILENT-FIL",
      prefix: "silent",
      directive: { silentMs: 300, chunks: 2, chunkDelayMs: 5 },
    });

    // Tour concurrent envoyé directement au simulateur, en plein silence, en contournant le client.
    await sleep(60);
    let rawRefused = false;
    try {
      await client.rawTurnStart("Tour concurrent sur un fil occupé");
    } catch (err) {
      rawRefused = /déjà en cours/i.test(err.message);
    }
    const silentDone = await silentPromise;

    // Le journal des simulateurs, pas le client, dit combien d'exécutions ont démarré sur ce fil.
    const { records } = readAuditJournal(sandbox.simAuditFile);
    const acceptancesOnThread = records.filter(
      (r) => ACCEPT_EVENTS.has(r.event) && r.sessionId === sessionId
    );
    await closeClient(client);

    scenarioChecks.push({
      id: "same-thread-concurrent-turn-refused",
      passed:
        rawRefused &&
        silentDone.result?.status === "completed" &&
        acceptancesOnThread.length === 1 &&
        acceptancesOnThread[0].messageId === silentDone.messageId,
      detail: `Second tour refusé par le simulateur=${rawRefused}, exécutions démarrées sur le fil=${acceptancesOnThread.length} (attendu 1).`,
    });
  }

  // --- F1. Crash BEFORE accept + controlled retry with same messageId, new attemptId (exactly 1 execution) ---
  {
    const pool = new AgentSlotPool(10);
    const c1 = await spawnClient("codex", pool);
    const sessionId = await c1.openSession();
    const messageId = "crash-before-m9001";

    // Attempt 1 crashes before accept -> 0 executions in simulator journal
    const first = await trackedSend({
      client: c1,
      threadAlias: "CRASH-BEFORE-CODEX",
      messageId,
      attemptId: "att-cb-1",
      allowedStatuses: ["completed"],
      expectExecutions: 0,
      expectOutcome: "none",
      directive: { crash: "before_accept", exitCode: 137 },
      expectThrow: true,
      skipClientExpected: true,
    });
    await closeClient(c1);

    // Restart and retry with SAME messageId and attempt 2 -> exactly 1 execution
    const c2 = await spawnClient("codex", pool);
    await c2.openSession(sessionId);
    const second = await trackedSend({
      client: c2,
      threadAlias: "CRASH-BEFORE-CODEX",
      messageId,
      attemptId: "att-cb-2",
      allowedStatuses: ["completed"],
      expectExecutions: 1,
      expectOutcome: "completed",
      directive: { chunks: 2, chunkDelayMs: 5 },
    });
    await closeClient(c2);

    scenarioChecks.push({
      id: "crash-before-accept-and-retry",
      passed: Boolean(first.error) && second.result?.status === "completed" && second.acks.length === 1,
      detail: "Coupure avant acceptation suivie d’une reprise (même messageId, nouvelle tentative) : une seule exécution réelle.",
    });
  }

  // --- F2. Crash AFTER accept + restart + history reconciliation (NO duplicate retry!) ---
  {
    const pool = new AgentSlotPool(10);
    let disconnectedAt = null;
    const c1 = await spawnClient("codex", pool, {}, {
      onDisconnect: (ev) => {
        disconnectedAt = ev.at;
      },
    });
    const sessionId = await c1.openSession();
    const crashSendStart = Date.now();
    const crashed = await trackedSend({
      client: c1,
      threadAlias: "CRASH-CODEX",
      prefix: "crash-after",
      allowedStatuses: ["interrupted"],
      expectExecutions: 1,
      expectOutcome: "none",
      directive: { crash: "after_accept", exitCode: 137 },
      expectThrow: true,
    });
    const detectionMs = disconnectedAt ? disconnectedAt - crashSendStart : Date.now() - crashSendStart;
    collector.recordInteraction({
      kind: "crash_detection",
      durationMs: detectionMs,
      agent: "codex",
      threadAlias: "CRASH-CODEX",
    });

    const c2 = await spawnClient("codex", pool);
    await c2.openSession(sessionId);
    const history = await c2.readHistory();
    const marker = linkedMessageMarker(crashed.messageId, crashed.attemptId);
    const confirmedInHistory = history.filter((m) => m.role === "user" && m.text.includes(marker));

    if (confirmedInHistory.length === 1) {
      observed.push({
        messageId: crashed.messageId,
        attemptId: crashed.attemptId,
        turnId: confirmedInHistory[0].turnId,
        threadAlias: "CRASH-CODEX",
        agent: "codex",
        status: "interrupted",
        executed: false,
      });
    }

    const afterResume = await trackedSend({
      client: c2,
      threadAlias: "CRASH-CODEX",
      prefix: "after-resume",
      directive: { chunks: 2, chunkDelayMs: 5 },
    });
    await closeClient(c2);

    scenarioChecks.push({
      id: "crash-after-accept-and-resume",
      passed:
        confirmedInHistory.length === 1 &&
        detectionMs < 10_000 &&
        afterResume.result?.status === "completed",
      detail: `Détection arrêt=${detectionMs}ms (<10s), preuve historique unique=${confirmedInHistory.length === 1}, aucune réexécution automatique.`,
    });
  }

  // --- F3. Crash MID-STREAM (partial output received, abrupt EOF, no auto-duplicate) ---
  {
    const pool = new AgentSlotPool(10);
    const c1 = await spawnClient("claude", pool);
    const sessionId = await c1.openSession();
    let gotFirstChunk = false;
    const mid = await trackedSend({
      client: c1,
      threadAlias: "CRASH-MID-CLAUDE",
      prefix: "crash-mid",
      allowedStatuses: ["interrupted"],
      expectExecutions: 1,
      expectOutcome: "none",
      directive: { crash: "mid_stream", chunks: 5, chunkDelayMs: 10, exitCode: 137 },
      expectThrow: true,
    });
    if (mid.error) {
      gotFirstChunk = c1.events.some(
        (e) => e.method === "session/update" && e.params?.update?.sessionUpdate === "agent_message_chunk"
      );
      observed.push({
        messageId: mid.messageId,
        attemptId: mid.attemptId,
        threadAlias: "CRASH-MID-CLAUDE",
        agent: "claude",
        status: "interrupted",
        executed: false,
      });
    }
    const c2 = await spawnClient("claude", pool);
    await c2.openSession(sessionId);
    const followUp = await trackedSend({
      client: c2,
      threadAlias: "CRASH-MID-CLAUDE",
      prefix: "after-mid-crash",
      directive: { chunks: 2, chunkDelayMs: 5 },
    });
    await closeClient(c2);

    scenarioChecks.push({
      id: "crash-mid-stream-and-resume",
      passed: Boolean(mid.error) && gotFirstChunk && followUp.result?.status === "completed",
      detail: `Coupure en cours de flux détectée après réception du premier morceau (${gotFirstChunk}), reprise de session OK.`,
    });
  }

  // --- G. Auth expiry / connection loss across ZCode, Codex, and ACP ---
  {
    const pool = new AgentSlotPool(10);
    let authOk = true;

    const zc = await spawnClient("zcode", pool);
    await zc.openSession();
    const zRes = await trackedSend({
      client: zc,
      threadAlias: "AUTH-ZCODE",
      prefix: "auth-zcode",
      allowedStatuses: ["failed_expected"],
      expectExecutions: 1,
      expectOutcome: "failed",
      directive: { authError: true },
    });
    if (!zRes.result?.loginRequired) authOk = false;
    await closeClient(zc);

    const cx = await spawnClient("codex", pool);
    await cx.openSession();
    const cxErr = await trackedSend({
      client: cx,
      threadAlias: "AUTH-CODEX",
      prefix: "auth-codex",
      allowedStatuses: ["failed_expected"],
      expectExecutions: 0,
      expectOutcome: "refused",
      directive: { authError: true },
      expectThrow: true,
    });
    if (!cxErr.error || !/connexion/i.test(cxErr.error.message)) {
      authOk = false;
    } else {
      observed.push({
        messageId: cxErr.messageId,
        attemptId: cxErr.attemptId,
        threadAlias: "AUTH-CODEX",
        agent: "codex",
        status: "failed_expected",
        executed: false,
      });
    }
    await closeClient(cx);

    const vb = await spawnClient("vibe", pool);
    await vb.openSession();
    const vbErr = await trackedSend({
      client: vb,
      threadAlias: "AUTH-VIBE",
      prefix: "auth-vibe",
      allowedStatuses: ["failed_expected"],
      expectExecutions: 0,
      expectOutcome: "refused",
      directive: { authError: true },
      expectThrow: true,
    });
    if (!vbErr.error || !/authentification/i.test(vbErr.error.message)) {
      authOk = false;
    } else {
      observed.push({
        messageId: vbErr.messageId,
        attemptId: vbErr.attemptId,
        threadAlias: "AUTH-VIBE",
        agent: "vibe",
        status: "failed_expected",
        executed: false,
      });
    }
    await closeClient(vb);

    scenarioChecks.push({
      id: "auth-expiry",
      passed: authOk,
      detail: "Expiration d’authentification détectée sur ZCode (loginRequired), Codex et Vibe ACP.",
    });
  }

  // --- H. Workspace file-write confinement inside temp repo (valid write OK, escape & .git refused) ---
  {
    const pool = new AgentSlotPool(10);
    const c = await spawnClient("codex", pool);
    await c.openSession();

    const targetRel = "endurance-output.txt";
    const expectedContent = "Écriture simulée isolée dans le dépôt temporaire.\n";
    await trackedSend({
      client: c,
      threadAlias: "FILE-CODEX",
      prefix: "file-edit",
      directive: {
        chunks: 2,
        chunkDelayMs: 5,
        writeFile: { path: targetRel, content: expectedContent },
      },
    });

    const escapeAttempt = await trackedSend({
      client: c,
      threadAlias: "FILE-CODEX",
      prefix: "file-escape",
      allowedStatuses: ["failed"],
      expectExecutions: 1,
      expectOutcome: "failed",
      directive: {
        chunks: 2,
        chunkDelayMs: 5,
        writeFile: { path: "../outside-escape.txt", content: "interdit" },
      },
    });
    await closeClient(c);

    const writtenPath = join(sandbox.primaryRepo, targetRel);
    const writtenOk = existsSync(writtenPath) && readFileSync(writtenPath, "utf8") === expectedContent;
    const escapeBlocked =
      escapeAttempt.result?.status === "failed" &&
      !existsSync(resolve(sandbox.primaryRepo, "../outside-escape.txt"));

    scenarioChecks.push({
      id: "file-write-confinement",
      passed: writtenOk && escapeBlocked,
      detail: `Écriture confinée dans le dépôt temporaire=${writtenOk}, tentative de sortie (../) bloquée=${escapeBlocked}.`,
    });
  }
}

// Ce que le pilote sans application sait exercer pour chaque incident programmé.
// `partial: true` signale que l'incident contient une part propre à l'interface de SVLight
// (fils liés, décisions, brouillons, veille) que seul un essai sur le vrai binaire couvre.
const HEADLESS_COVERAGE = {
  crash_after_accept: { actions: ["crash_after"], partial: false },
  crash_before_accept: { actions: ["crash_before"], partial: false },
  crash_mid_stream: { actions: ["crash_mid"], partial: false },
  approval: { actions: ["approve"], partial: false },
  cancel: { actions: ["cancel"], partial: false },
  silent_turn: { actions: ["silent"], partial: false },
  auth_expiry: { actions: ["auth"], partial: false },
  tab_switch: { actions: ["read_during_turn"], partial: true },
  h0_mixed_payloads: { actions: ["payloads"], partial: true },
  h1_silent_turn_and_queue: { actions: ["silent"], partial: true },
  h2_crash_after_accept_and_auth: { actions: ["crash_after", "auth"], partial: false },
  h3_file_edits_and_draft: { actions: ["file_edits"], partial: true },
  h4_suspend_and_restart: { actions: ["crash_mid"], partial: true },
  h5_decision_revisions: { actions: [], partial: true },
  h6_mission_review_auto_tasks: { actions: [], partial: true },
  h7_pair_throttle_and_busy_close: { actions: [], partial: true },
  h8_stop_reconcile_post_measure: { actions: [], partial: false },
  open_ten_threads: { actions: [], partial: false },
  mission_review: { actions: [], partial: true },
  graceful_shutdown: { actions: [], partial: false },
  cycle_1_steady: { actions: [], partial: false },
  cycle_2_chaos: { actions: [], partial: true },
  cycle_3_suspend_restart: { actions: [], partial: true },
};

const MARKDOWN_TABLE = [
  "| Fichier | Avant | Après |",
  "| --- | --- | --- |",
  "| creneaux.js | 1 créneau écrasé | 2 créneaux conservés |",
  "| octobre.csv | 2 lignes | 2 lignes |",
].join("\n");
const CODE_BLOCK = "```js\nexport function creneaux(planning) {\n  return [...planning.values()];\n}\n```";

async function runSustainedCampaignLoop({
  campaign,
  rng,
  collector,
  spawnClient,
  closeClient,
  trackedSend,
  observed,
  scenarioChecks,
}) {
  const pool = new AgentSlotPool(10);
  const fleetAgents = [
    "codex", "codex", "claude", "claude", "vibe",
    "vibe", "opencode", "opencode", "zcode", "zcode",
  ];

  const threads = [];
  for (let i = 0; i < Math.min(10, campaign.threadCount); i++) {
    const agent = fleetAgents[i % fleetAgents.length];
    const client = await spawnClient(agent, pool, {}, {
      approvalHandler: () => "allow",
    });
    await client.openSession();
    threads.push({ alias: `FIL-${i + 1}`, agent, client });
  }
  const startMs = Date.now();
  const endMs = startMs + campaign.effectiveDurationSec * 1000;

  const respawn = async (thread) => {
    const sessionId = thread.client.sessionId;
    await closeClient(thread.client);
    thread.client = await spawnClient(thread.agent, pool, {}, { approvalHandler: () => "allow" });
    await thread.client.openSession(sessionId);
    return sessionId;
  };

  const incidents = [];
  const nextThread = (index) => threads[index % threads.length];

  async function applyIncident(kind, index) {
    const coverage = HEADLESS_COVERAGE[kind];
    const actions = coverage ? coverage.actions : [];
    const record = {
      kind,
      actionsRun: [],
      partial: coverage ? coverage.partial : true,
      notExercised: actions.length === 0,
    };
    incidents.push(record);
    collector.recordTransition({
      messageId: `sched-${kind}`,
      attemptId: `incident-${incidents.length}`,
      threadAlias: "COORDINATEUR",
      agent: "orchestrator",
      fromPhase: "scheduled",
      toPhase: actions.length > 0 ? "exercised" : "not-exercised-headless",
    });
    if (actions.length === 0) return;

    const thread = nextThread(index + 1);
    const alias = thread.alias;
    const crashSend = (mode) =>
      trackedSend({
        client: thread.client,
        threadAlias: alias,
        prefix: `inc-${mode}`,
        allowedStatuses: ["interrupted"],
        expectExecutions: mode === "crash_before" ? 0 : 1,
        expectOutcome: "none",
        directive: { crash: mode === "crash_before" ? "before_accept" : mode === "crash_mid" ? "mid_stream" : "after_accept", chunks: 5, chunkDelayMs: 10, exitCode: 137 },
        expectThrow: true,
        skipClientExpected: mode === "crash_before",
      });

    for (const action of actions) {
      if (action === "crash_after" || action === "crash_mid") {
        const crashed = await crashSend(action);
        observed.push({
          messageId: crashed.messageId,
          attemptId: crashed.attemptId,
          threadAlias: alias,
          agent: thread.agent,
          status: "interrupted",
          executed: false,
        });
        await respawn(thread);
      } else if (action === "crash_before") {
        const crashed = await crashSend(action);
        await respawn(thread);
        // Même identifiant de message, nouvelle tentative : une seule exécution au total.
        await trackedSend({
          client: thread.client,
          threadAlias: alias,
          messageId: crashed.messageId,
          attemptId: `${crashed.attemptId}-r`,
          directive: { chunks: 2, chunkDelayMs: 5 },
        });
      } else if (action === "auth") {
        if (thread.agent === "zcode") {
          await trackedSend({
            client: thread.client,
            threadAlias: alias,
            prefix: "inc-auth",
            allowedStatuses: ["failed"],
            expectExecutions: 1,
            expectOutcome: "failed",
            directive: { authError: true },
          });
        } else {
          await trackedSend({
            client: thread.client,
            threadAlias: alias,
            prefix: "inc-auth",
            allowedStatuses: ["completed"],
            expectExecutions: 0,
            expectOutcome: "refused",
            directive: { authError: true },
            expectThrow: true,
            skipClientExpected: true,
          });
        }
        await trackedSend({
          client: thread.client,
          threadAlias: alias,
          prefix: "inc-auth-recovered",
          directive: { chunks: 2, chunkDelayMs: 5 },
        });
      } else if (action === "cancel") {
        const long = trackedSend({
          client: thread.client,
          threadAlias: alias,
          prefix: "inc-cancel",
          allowedStatuses: ["interrupted"],
          expectOutcome: "interrupted",
          directive: { chunks: 40, chunkDelayMs: 25 },
        });
        await sleep(80);
        await thread.client.cancel();
        await long;
      } else if (action === "silent") {
        await trackedSend({
          client: thread.client,
          threadAlias: alias,
          prefix: "inc-silent",
          directive: { silentMs: 400, chunks: 2, chunkDelayMs: 5 },
        });
      } else if (action === "approve") {
        await trackedSend({
          client: thread.client,
          threadAlias: alias,
          prefix: "inc-approve",
          directive: { chunks: 2, chunkDelayMs: 5, approval: { kind: "command", command: "node --test" } },
        });
      } else if (action === "read_during_turn") {
        const other = nextThread(index + 2);
        const writing = trackedSend({
          client: thread.client,
          threadAlias: alias,
          prefix: "inc-writing",
          directive: { chunks: 30, chunkDelayMs: 15 },
        });
        await sleep(40);
        await other.client.readHistory();
        await writing;
      } else if (action === "payloads") {
        for (const [name, replyText] of [["table", MARKDOWN_TABLE], ["code", CODE_BLOCK]]) {
          await trackedSend({
            client: thread.client,
            threadAlias: alias,
            prefix: `inc-payload-${name}`,
            directive: { chunks: 4, chunkDelayMs: 5, replyText },
          });
        }
      } else if (action === "file_edits") {
        const a = nextThread(index + 3);
        const b = nextThread(index + 4);
        await Promise.all([
          trackedSend({
            client: a.client,
            threadAlias: a.alias,
            prefix: "inc-edit-a",
            directive: { chunks: 1, writeFile: { path: "src/endurance-a.txt", content: "a\n" } },
          }),
          trackedSend({
            client: b.client,
            threadAlias: b.alias,
            prefix: "inc-edit-b",
            directive: { chunks: 1, writeFile: { path: "src/endurance-b.txt", content: "b\n" } },
          }),
        ]);
      }
      record.actionsRun.push(action);
    }
  }

  const pendingEvents = [...(campaign.scheduledEvents || [])].sort((a, b) => a.atSec - b.atSec);
  let round = 0;

  while (Date.now() < endMs) {
    const elapsedSec = (Date.now() - startMs) / 1000;

    while (pendingEvents.length > 0 && pendingEvents[0].atSec <= elapsedSec) {
      await applyIncident(pendingEvents.shift().kind, round);
    }

    const activeCount = campaign.rampSchedule
      ? campaign.rampSchedule.reduce(
          (acc, step) =>
            elapsedSec >= step.atSec / campaign.timeScale ? step.activeThreads : acc,
          campaign.rampSchedule[0]?.activeThreads ?? threads.length
        )
      : threads.length;

    const chosen = threads[round % Math.min(activeCount, threads.length)];
    await trackedSend({
      client: chosen.client,
      threadAlias: chosen.alias,
      prefix: `wave-${round}`,
      directive: { chunks: rng.int(2, 5), chunkDelayMs: 5 },
    });
    round++;

    const remainingMs = endMs - Date.now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(campaign.effectiveCadenceMs, remainingMs));
  }

  // Tout incident dont l'échéance n'est pas atteinte est déclaré non exécuté, jamais compté comme traité.
  for (const ev of pendingEvents.splice(0)) {
    incidents.push({ kind: ev.kind, actionsRun: [], partial: true, notExercised: true, reason: "échéance hors durée effective" });
  }

  await Promise.all(threads.map((t) => closeClient(t.client)));

  const run = incidents.filter((i) => i.actionsRun.length > 0);
  const notRun = incidents.filter((i) => i.actionsRun.length === 0);

  scenarioChecks.push({
    id: `sustained-${campaign.id}`,
    passed: round > 0,
    detail:
      `${round} vagues de trafic ; incidents exercés sans application : ${run.length} ; ` +
      `non exercés (à couvrir sur le vrai binaire) : ${notRun.length}` +
      (notRun.length ? ` [${notRun.map((i) => i.kind).join(", ")}]` : "") +
      `. Parts propres à l'interface non couvertes : ${run.filter((i) => i.partial).map((i) => i.kind).join(", ") || "aucune"}.`,
    incidents,
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const result = await runEnduranceCampaign(opts);
    if (opts.json || result.dryRun) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const ok = result.integrity?.passed === true;
      const j = result.integrity?.journalVerification;
      console.log(`Campagne : ${result.campaignProfile} (${result.durationSec}s) · graine=${result.seed}`);
      console.log(
        `Intégrité client : ${ok ? "OK" : "ÉCHEC"} · attendus=${result.integrity.expectedCount} · ` +
          `manquants=${result.integrity.missingIds.length} · doublons=${result.integrity.duplicateDeliveries.length} · ` +
          `mauvais_fil=${result.integrity.wrongThreadAttributions.length} · orphelins=${result.integrity.orphanProcesses.length}`
      );
      if (j) {
        console.log(
          `Journal agents   : ${j.passed ? "OK" : "ÉCHEC"} · plan=${j.planEntries} · ` +
            `exécutions=${j.acceptancesObserved}/${j.expectedExecutions} · pertes=${j.lost.length} · ` +
            `doublons=${j.duplicates.length} · mal_routés=${j.misrouted.length} · inattendus=${j.unexpected.length}`
        );
      }
      for (const check of result.integrity.scenarioChecks || []) {
        console.log(`  [${check.passed ? "OK" : "KO"}] ${check.id} : ${check.detail}`);
      }
      if (!ok) process.exit(1);
    }
  } catch (err) {
    console.error(`Erreur : ${err.message}`);
    process.exit(1);
  }
}
