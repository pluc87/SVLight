import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  SCHEMA_VERSION,
  computeMemoryDrift,
  computeStabilizedValue,
  computeStats,
  createMetricsCollector,
  fromBenchSampleRows,
  reconcileIntegrity,
} from "../lib/metrics-interface.mjs";
import { aggregateResourceSample, queryOsProcesses, queryProcessTree } from "../lib/process-sampler.mjs";
import { createTelemetryLog, sanitizeTelemetryValue } from "../lib/telemetry-log.mjs";

test("la télémétrie supprime prompts, pièces jointes, chemins privés, emails et jetons", () => {
  const cleaned = sanitizeTelemetryValue({
    messageId: "m1",
    prompt: "Texte confidentiel du prompt",
    attachments: [{ dataBase64: "AAAA" }],
    email: "alice@example.com",
    cwd: "C:\\Users\\Alice\\secret-repo",
    note: "Envoyé depuis C:\\Users\\Alice\\proj et /home/alice/code par bob@corp.tld avec Bearer tok_1234567890",
  });

  assert.equal(cleaned.messageId, "m1");
  assert.equal("prompt" in cleaned, false);
  assert.equal("attachments" in cleaned, false);
  assert.equal("email" in cleaned, false);
  assert.equal("cwd" in cleaned, false);
  assert.doesNotMatch(cleaned.note, /Alice|alice|bob@corp|tok_1234567890/);
  assert.match(cleaned.note, /\[redacted-path\]/);
  assert.match(cleaned.note, /\[redacted-email\]/);
  assert.match(cleaned.note, /\[redacted-token\]/);
});

test("le journal technique borne sa taille et effectue une rotation", () => {
  const dir = mkdtempSync(join(tmpdir(), "svlight-telemetry-rot-"));
  try {
    const log = createTelemetryLog({ dir, maxBytes: 1024, maxFiles: 3 });
    for (let i = 0; i < 40; i++) {
      log.write({ kind: "transition", messageId: `m-${i}`, attemptId: `a-${i}`, agent: "codex" });
    }
    const stats = log.stats();
    assert.ok(stats.rotations >= 1, "une rotation doit avoir eu lieu");
    assert.ok(stats.fileCount <= 4, "le nombre de fichiers reste borné par maxFiles + actif");
    const content = readFileSync(log.files()[0], "utf8");
    assert.ok(content.trim().split("\n").every((line) => JSON.parse(line).kind === "transition"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("l'agrégateur déduplique les PID partagés, sépare le GPU et ne substitue jamais WorkingSet64 à WorkingSetPrivate", () => {
  const sample = aggregateResourceSample({
    processes: [
      { pid: 100, name: "svlight", privateWorkingSetBytes: 50_000, privateCommitBytes: 80_000, cpuTimeMs: 10 },
      // PID partagé dupliqué : doit être ignoré au second passage
      { pid: 100, name: "svlight", privateWorkingSetBytes: 50_000, privateCommitBytes: 80_000, cpuTimeMs: 10 },
      // Processus dont WorkingSetPrivate est indisponible (null)
      { pid: 200, name: "node", privateWorkingSetBytes: null, workingSetBytes: 999_999, privateCommitBytes: 40_000, cpuTimeMs: 20 },
    ],
    gpuDedicatedBytes: 300_000,
    samplingError: null,
  });

  assert.equal(sample.samplingStatus, "ok");
  assert.equal(sample.processCount, 2);
  assert.equal(sample.deduplicatedSharedPids, 1);
  // GPU jamais additionné à la mémoire physique
  assert.equal(sample.gpu.dedicatedBytes, 300_000);
  assert.equal(sample.gpu.includedInPhysicalRam, false);
  assert.equal(sample.physicalRam.privateCommitBytes, 120_000);
  // WorkingSet64 (999_999) ne remplace PAS WorkingSetPrivate (null)
  assert.equal(sample.physicalRam.privateWorkingSetBytes, 50_000);
  assert.equal(sample.physicalRam.privateWorkingSetComplete, false);
  assert.equal(sample.byCategory.cli.privateWorkingSetBytes, null);
  assert.equal(sample.byCategory.cli.privateWorkingSetComplete, false);
});

test("une erreur d'échantillonnage est remontée explicitement sans jamais inventer une mesure", () => {
  const sample = aggregateResourceSample({
    processes: [],
    gpuDedicatedBytes: null,
    samplingError: "PowerShell indisponible (test)",
  });
  assert.equal(sample.samplingStatus, "error");
  assert.match(sample.samplingError, /PowerShell indisponible/);
  assert.equal(sample.physicalRam.privateWorkingSetBytes, null);
  assert.equal(sample.physicalRam.privateCommitBytes, null);
  assert.equal(sample.cpuPercent, null);
});

test("queryOsProcesses et queryProcessTree interrogent réellement le processus courant sans erreur", async () => {
  const raw = await queryOsProcesses([process.pid]);
  assert.equal(raw.samplingError, null);
  assert.equal(raw.processes.length, 1);
  assert.equal(raw.processes[0].pid, process.pid);
  assert.ok(raw.processes[0].privateCommitBytes > 0);

  const tree = await queryProcessTree([process.pid]);
  assert.equal(tree.samplingError, null);
  assert.ok(tree.treePids.includes(process.pid));
});

test("fromBenchSampleRows convertit directement les lignes Get-BenchSample (tools/bench/lib.ps1)", () => {
  const sample = fromBenchSampleRows(
    [
      { Pid: 10, Name: "svlight.exe", PrivateBytes: 100_000, WsPrivate: 70_000, WsSource: "perf", CpuPctCore: 1.5, Handles: 50, Threads: 12 },
      { Pid: 11, Name: "msedgewebview2.exe", PrivateBytes: 200_000, WsPrivate: 150_000, WsSource: "perf", CpuPctCore: 2.5, Handles: 90, Threads: 20 },
      { Pid: 11, Name: "msedgewebview2.exe", PrivateBytes: 200_000, WsPrivate: 150_000, WsSource: "perf", CpuPctCore: 2.5, Handles: 90, Threads: 20 },
    ],
    { elapsedSec: 30 }
  );
  assert.equal(sample.processCount, 2);
  assert.equal(sample.deduplicatedSharedPids, 1);
  assert.equal(sample.physicalRam.privateWorkingSetBytes, 220_000);
  assert.equal(sample.physicalRam.privateCommitBytes, 300_000);
  assert.equal(sample.byCategory.editor.processCount, 1);
  assert.equal(sample.byCategory.webview.processCount, 1);
  assert.equal(sample.cpuPercent, 4);
});

test("statistiques, stabilisation 30 s / 120 s et détection de dérive mémoire H+1 vs H+7 (> 10 %)", () => {
  const stats = computeStats([10, 20, 30, 40, 100]);
  assert.equal(stats.min, 10);
  assert.equal(stats.max, 100);
  assert.equal(stats.span, 90);
  assert.equal(stats.median, 30);
  assert.ok(stats.p95 >= 80 && stats.p95 <= 100);

  const samples = [
    { elapsedSec: 30, samplingStatus: "ok", physicalRam: { privateWorkingSetBytes: 100 } },
    { elapsedSec: 120, samplingStatus: "ok", physicalRam: { privateWorkingSetBytes: 110 } },
    { elapsedSec: 3700, samplingStatus: "ok", physicalRam: { privateWorkingSetBytes: 1000 } },
    { elapsedSec: 3900, samplingStatus: "ok", physicalRam: { privateWorkingSetBytes: 1000 } },
    { elapsedSec: 25300, samplingStatus: "ok", physicalRam: { privateWorkingSetBytes: 1150 } },
    { elapsedSec: 25500, samplingStatus: "ok", physicalRam: { privateWorkingSetBytes: 1150 } },
  ];
  assert.equal(computeStabilizedValue(samples, 30, 5), 100);
  assert.equal(computeStabilizedValue(samples, 120, 5), 110);

  const drift = computeMemoryDrift(samples);
  assert.equal(drift.evaluated, true);
  assert.equal(drift.deltaPct, 15);
  assert.equal(drift.alert, true);
});

test("reconcileIntegrity vérifie les 4 identifiants (messageId, attemptId, sessionId, turnId) et rejette les anomalies", () => {
  const ok = reconcileIntegrity({
    expected: [
      { messageId: "m1", attemptId: "a1", sessionId: "s1", turnId: "t1", threadAlias: "FIL-1", allowedStatuses: ["completed"] },
    ],
    observed: [
      { messageId: "m1", attemptId: "a1", sessionId: "s1", turnId: "t1", threadAlias: "FIL-1", status: "completed", executed: true },
    ],
    orphanPids: [],
  });
  assert.equal(ok.passed, true);
  assert.equal(ok.distinctSessionsObserved, 1);

  const badSession = reconcileIntegrity({
    expected: [
      { messageId: "m1", attemptId: "a1", sessionId: "s1", turnId: "t1", threadAlias: "FIL-1", allowedStatuses: ["completed"] },
    ],
    observed: [
      { messageId: "m1", attemptId: "a1", sessionId: "s-wrong", turnId: "t1", threadAlias: "FIL-1", status: "completed", executed: true },
    ],
    orphanPids: [],
  });
  assert.equal(badSession.passed, false);
  assert.equal(badSession.sessionMismatches.length, 1);

  const badTurn = reconcileIntegrity({
    expected: [
      { messageId: "m1", attemptId: "a1", turnId: "t1", threadAlias: "FIL-1", allowedStatuses: ["completed"] },
    ],
    observed: [
      { messageId: "m1", attemptId: "a1", turnId: "t-wrong", threadAlias: "FIL-1", status: "completed", executed: true },
    ],
    orphanPids: [],
  });
  assert.equal(badTurn.passed, false);
  assert.equal(badTurn.turnMismatches.length, 1);

  const dupAttempt = reconcileIntegrity({
    expected: [
      { messageId: "m1", attemptId: "a1", turnId: "t1", threadAlias: "FIL-1", allowedStatuses: ["completed"] },
    ],
    observed: [
      { messageId: "m1", attemptId: "a1", turnId: "t1", threadAlias: "FIL-1", status: "completed", executed: true },
      { messageId: "m1", attemptId: "a1", turnId: "t2", threadAlias: "FIL-1", status: "completed", executed: true },
    ],
    orphanPids: [],
  });
  assert.equal(dupAttempt.passed, false);
  assert.equal(dupAttempt.duplicateDeliveries.length, 1);
  assert.equal(dupAttempt.duplicateAttempts.length, 1);
});

test("createMetricsCollector produit un rapport svlight.metrics.v1 complet sur disque", async () => {
  const dir = mkdtempSync(join(tmpdir(), "svlight-metrics-out-"));
  try {
    const collector = createMetricsCollector({
      suite: "performance",
      scenario: "unit-check",
      outputDir: dir,
      seed: 42,
    });
    collector.recordTransition({
      messageId: "m1",
      attemptId: "a1",
      turnId: "t1",
      agent: "codex",
      fromPhase: "queued",
      toPhase: "completed",
      bytes: 128,
    });
    collector.recordInteraction({ kind: "keystroke", durationMs: 12, agent: "codex" });
    await collector.sampleNow({
      sampler: async () => ({
        processes: [{ pid: 1, name: "svlight", privateWorkingSetBytes: 50_000, privateCommitBytes: 70_000, cpuTimeMs: 5 }],
        gpuDedicatedBytes: null,
        samplingError: null,
      }),
    });
    const report = collector.finalize();
    assert.equal(report.schemaVersion, SCHEMA_VERSION);
    assert.equal(report.interactions.keystroke.median, 12);
    assert.equal(report.resources.validSampleCount, 1);
    const saved = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    assert.equal(saved.schemaVersion, SCHEMA_VERSION);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
