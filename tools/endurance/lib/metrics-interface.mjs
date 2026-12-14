import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, platform, release } from "node:os";
import { join } from "node:path";
import {
  RESOURCE_CATEGORIES,
  aggregateResourceSample,
  findOrphanProcesses,
  fromBenchSampleRows,
  queryOsProcesses,
} from "./process-sampler.mjs";
import { createTelemetryLog, sanitizeTelemetryValue } from "./telemetry-log.mjs";

export const SCHEMA_VERSION = "svlight.metrics.v1";
export { RESOURCE_CATEGORIES, fromBenchSampleRows };

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const rank = (p / 100) * (sortedValues.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sortedValues[low];
  const weight = rank - low;
  return sortedValues[low] + (sortedValues[high] - sortedValues[low]) * weight;
}

export function computeStats(values) {
  const nums = values
    .filter((v) => v !== null && v !== undefined)
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!nums.length) {
    return { count: 0, min: null, max: null, span: null, median: null, mean: null, p95: null, p99: null };
  }
  const sum = nums.reduce((acc, v) => acc + v, 0);
  const min = nums[0];
  const max = nums[nums.length - 1];
  return {
    count: nums.length,
    min: round2(min),
    max: round2(max),
    span: round2(max - min),
    median: round2(percentile(nums, 50)),
    mean: round2(sum / nums.length),
    p95: round2(percentile(nums, 95)),
    p99: round2(percentile(nums, 99)),
  };
}

function round2(n) {
  return Number(Number(n).toFixed(2));
}

export function computeStabilizedValue(samples, targetElapsedSec, windowSec = 5, selector) {
  const pick = selector || ((s) => s.physicalRam?.privateWorkingSetBytes);
  const matching = samples
    .filter((s) => s.samplingStatus !== "error" && Math.abs((s.elapsedSec ?? 0) - targetElapsedSec) <= windowSec)
    .map(pick)
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  if (!matching.length) return null;
  return computeStats(matching).median;
}

export function computeMemoryDrift(samples, options = {}) {
  const windowA = options.windowA || { startSec: 3600, endSec: 4500 }; // H+1 .. H+1h15
  const windowB = options.windowB || { startSec: 25200, endSec: 26100 }; // H+7 .. H+7h15
  const thresholdPct = Number(options.thresholdPct ?? 10);
  const selector = options.selector || ((s) => s.physicalRam?.privateWorkingSetBytes);

  const valid = samples.filter((s) => s.samplingStatus !== "error");
  const valsA = valid
    .filter((s) => s.elapsedSec >= windowA.startSec && s.elapsedSec <= windowA.endSec)
    .map(selector)
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  const valsB = valid
    .filter((s) => s.elapsedSec >= windowB.startSec && s.elapsedSec <= windowB.endSec)
    .map(selector)
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));

  if (!valsA.length || !valsB.length) {
    return {
      evaluated: false,
      reason: "échantillons insuffisants pour les deux fenêtres de dérive",
      windowA,
      windowB,
      samplesA: valsA.length,
      samplesB: valsB.length,
      thresholdPct,
      alert: false,
    };
  }

  const medianA = computeStats(valsA).median;
  const medianB = computeStats(valsB).median;
  const deltaBytes = round2(medianB - medianA);
  const deltaPct = medianA > 0 ? round2(((medianB - medianA) / medianA) * 100) : 0;

  return {
    evaluated: true,
    windowA,
    windowB,
    samplesA: valsA.length,
    samplesB: valsB.length,
    medianABytes: medianA,
    medianBBytes: medianB,
    deltaBytes,
    deltaPct,
    thresholdPct,
    alert: deltaPct > thresholdPct,
  };
}

/**
 * Reconciles all three identifiers required by the Banc commun:
 *   - messageId (identifiant de message)
 *   - attemptId (identifiant de tentative de remise)
 *   - turnId    (identifiant de tour)
 * Detects missing deliveries, duplicate executions (per message OR per attempt),
 * mismatched attemptId/turnId, wrong thread attributions, unexpected IDs,
 * unexplained statuses, and orphan child processes.
 */
export function reconcileIntegrity({
  expected = [],
  observed = [],
  trackedPids = [],
  orphanPids = null,
}) {
  const expectedMap = new Map();
  for (const item of expected) {
    expectedMap.set(item.messageId, item);
  }

  const observedByMessage = new Map();
  const observedByAttempt = new Map();
  const unexpectedIds = [];
  const wrongThreadAttributions = [];
  const sessionMismatches = [];
  const duplicateDeliveries = [];
  const duplicateAttempts = [];
  const attemptMismatches = [];
  const turnMismatches = [];
  const unexplainedIds = [];

  for (const obs of observed) {
    if (!obs.messageId) {
      unexplainedIds.push({ reason: "identifiant de message manquant", threadAlias: obs.threadAlias ?? null });
      continue;
    }
    const list = observedByMessage.get(obs.messageId) || [];
    list.push(obs);
    observedByMessage.set(obs.messageId, list);

    if (obs.attemptId) {
      const aList = observedByAttempt.get(obs.attemptId) || [];
      aList.push(obs);
      observedByAttempt.set(obs.attemptId, aList);
    }

    const exp = expectedMap.get(obs.messageId);
    if (!exp) {
      unexpectedIds.push(obs.messageId);
      continue;
    }
    if (exp.threadAlias && obs.threadAlias && exp.threadAlias !== obs.threadAlias) {
      wrongThreadAttributions.push({
        messageId: obs.messageId,
        expectedThread: exp.threadAlias,
        observedThread: obs.threadAlias,
      });
    }
    if (exp.sessionId && obs.sessionId && exp.sessionId !== obs.sessionId) {
      sessionMismatches.push({
        messageId: obs.messageId,
        attemptId: obs.attemptId ?? null,
        expectedSessionId: exp.sessionId,
        observedSessionId: obs.sessionId,
      });
    }
    if (exp.attemptId && obs.attemptId && exp.attemptId !== obs.attemptId) {
      attemptMismatches.push({
        messageId: obs.messageId,
        expectedAttemptId: exp.attemptId,
        observedAttemptId: obs.attemptId,
      });
    }
    if (exp.turnId && obs.turnId && exp.turnId !== obs.turnId) {
      turnMismatches.push({
        messageId: obs.messageId,
        attemptId: obs.attemptId ?? null,
        expectedTurnId: exp.turnId,
        observedTurnId: obs.turnId,
      });
    }
  }

  for (const [attemptId, hits] of observedByAttempt) {
    const executed = hits.filter((h) => h.status === "completed" || h.executed === true);
    if (executed.length > 1) {
      duplicateAttempts.push({ attemptId, messageId: executed[0].messageId, count: executed.length });
    }
  }

  const missingIds = [];
  const explainedStatuses = { completed: 0, interrupted: 0, uncertain: 0, declined: 0, failed_expected: 0 };

  for (const [id, exp] of expectedMap) {
    const hits = observedByMessage.get(id) || [];
    if (hits.length === 0) {
      missingIds.push(id);
      continue;
    }
    const completedExecutions = hits.filter((h) => h.status === "completed" || h.executed === true);
    if (completedExecutions.length > 1) {
      duplicateDeliveries.push({
        messageId: id,
        attemptIds: completedExecutions.map((h) => h.attemptId ?? null),
        turnIds: completedExecutions.map((h) => h.turnId ?? null),
        count: completedExecutions.length,
      });
    }
    const finalHit = hits[hits.length - 1];
    if (exp.requireAttemptId && !finalHit.attemptId) {
      attemptMismatches.push({
        messageId: id,
        expectedAttemptId: exp.attemptId ?? "(requis)",
        observedAttemptId: null,
      });
    }
    if (exp.requireTurnId && finalHit.executed && !finalHit.turnId) {
      turnMismatches.push({
        messageId: id,
        attemptId: finalHit.attemptId ?? null,
        expectedTurnId: exp.turnId ?? "(requis)",
        observedTurnId: null,
      });
    }
    if (exp.allowedStatuses && !exp.allowedStatuses.includes(finalHit.status)) {
      unexplainedIds.push({
        messageId: id,
        attemptId: finalHit.attemptId ?? null,
        turnId: finalHit.turnId ?? null,
        expectedStatuses: exp.allowedStatuses,
        observedStatus: finalHit.status,
      });
    } else if (finalHit.status in explainedStatuses) {
      explainedStatuses[finalHit.status]++;
    }
  }

  const aliveOrphans = Array.isArray(orphanPids) ? orphanPids : findOrphanProcesses(trackedPids);

  const passed =
    missingIds.length === 0 &&
    duplicateDeliveries.length === 0 &&
    duplicateAttempts.length === 0 &&
    attemptMismatches.length === 0 &&
    sessionMismatches.length === 0 &&
    turnMismatches.length === 0 &&
    unexpectedIds.length === 0 &&
    wrongThreadAttributions.length === 0 &&
    unexplainedIds.length === 0 &&
    aliveOrphans.length === 0;

  return {
    passed,
    expectedCount: expectedMap.size,
    observedCount: observed.length,
    distinctAttemptsObserved: observedByAttempt.size,
    distinctSessionsObserved: new Set(observed.map((o) => o.sessionId).filter(Boolean)).size,
    distinctTurnsObserved: new Set(observed.map((o) => o.turnId).filter(Boolean)).size,
    explainedStatuses,
    missingIds,
    duplicateDeliveries,
    duplicateAttempts,
    attemptMismatches,
    sessionMismatches,
    turnMismatches,
    unexpectedIds,
    wrongThreadAttributions,
    unexplainedIds,
    orphanProcesses: aliveOrphans,
  };
}

function detectGitCommit(repoRoot) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot || process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function detectAppVersion(repoRoot) {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot || process.cwd(), "package.json"), "utf8"));
    return pkg.version || "unknown";
  } catch {
    return "unknown";
  }
}

export function createMetricsCollector(options = {}) {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const runId = options.runId || `run-${startedAtMs}-${Math.floor(Math.random() * 10000)}`;
  const outputDir = options.outputDir || null;
  if (outputDir) mkdirSync(outputDir, { recursive: true });

  const telemetry = createTelemetryLog({
    dir: outputDir,
    baseName: options.telemetryBaseName || "telemetry",
    maxBytes: options.telemetryMaxBytes || 2 * 1024 * 1024,
    maxFiles: options.telemetryMaxFiles || 5,
  });

  const samplesPath = outputDir ? join(outputDir, "resource-samples.ndjson") : null;
  const interactions = new Map(); // kind -> number[]
  const resourceSamples = [];
  const maxStoredSamples = Math.max(60, Number(options.maxStoredSamples) || 90_000);
  const transitionCounts = {};
  const errorCounts = {};
  const agentBytes = {};
  const previousCpu = new Map();
  let samplerTimer = null;
  let samplingInFlight = false;

  const metadata = {
    schemaVersion: SCHEMA_VERSION,
    runId,
    suite: options.suite || "endurance",
    scenario: options.scenario || "default",
    campaignProfile: options.campaignProfile || "smoke",
    commit: options.commit || detectGitCommit(options.repoRoot),
    appVersion: options.appVersion || detectAppVersion(options.repoRoot),
    nodeVersion: process.version,
    os: { platform: platform(), release: release(), arch: arch() },
    seed: options.seed ?? null,
    startedAt,
    config: sanitizeTelemetryValue(options.config || {}),
  };

  function recordTransition(event) {
    const elapsedMs = Date.now() - startedAtMs;
    const record = telemetry.write({
      kind: "transition",
      elapsedMs,
      messageId: event.messageId ?? null,
      attemptId: event.attemptId ?? null,
      turnId: event.turnId ?? null,
      threadAlias: event.threadAlias ?? null,
      agent: event.agent ?? null,
      fromPhase: event.fromPhase ?? null,
      toPhase: event.toPhase ?? null,
      bytes: Number(event.bytes) || 0,
      errorCode: event.errorCode ?? null,
      durationMs: event.durationMs ?? null,
    });

    const phaseKey = `${record.fromPhase ?? "none"}->${record.toPhase ?? "none"}`;
    transitionCounts[phaseKey] = (transitionCounts[phaseKey] || 0) + 1;
    if (record.errorCode) {
      errorCounts[record.errorCode] = (errorCounts[record.errorCode] || 0) + 1;
    }
    if (record.agent && record.bytes > 0) {
      agentBytes[record.agent] = (agentBytes[record.agent] || 0) + record.bytes;
    }
    return record;
  }

  function recordInteraction({ kind, durationMs, agent = null, threadAlias = null }) {
    const ms = Number(durationMs);
    if (!kind || !Number.isFinite(ms) || ms < 0) return;
    if (!interactions.has(kind)) interactions.set(kind, []);
    const list = interactions.get(kind);
    if (list.length < 50_000) list.push(ms);
    telemetry.write({
      kind: "interaction",
      elapsedMs: Date.now() - startedAtMs,
      interactionKind: kind,
      durationMs: round2(ms),
      agent,
      threadAlias,
    });
  }

  function recordResourceSample(sample) {
    if (resourceSamples.length < maxStoredSamples) {
      resourceSamples.push(sample);
    }
    if (samplesPath) {
      appendFileSync(samplesPath, `${JSON.stringify(sample)}\n`, "utf8");
    }
    return sample;
  }

  async function sampleNow({
    pids = null,
    categoryByPid = new Map(),
    includeGpu = false,
    sampler = null,
    intervalMs = 1000,
  } = {}) {
    const elapsedSec = (Date.now() - startedAtMs) / 1000;
    const raw = sampler
      ? await sampler(pids)
      : await queryOsProcesses(pids, { includeGpu });
    const sample = aggregateResourceSample(raw, {
      elapsedSec,
      categoryByPid,
      previousCpu,
      intervalMs,
    });
    return recordResourceSample(sample);
  }

  function startSampling({ intervalMs = 1000, getTargets, includeGpu = false, sampler = null } = {}) {
    stopSampling();
    const step = async () => {
      if (samplingInFlight) return;
      samplingInFlight = true;
      try {
        const targets = getTargets ? getTargets() : { pids: [process.pid], categoryByPid: new Map() };
        await sampleNow({
          pids: targets.pids,
          categoryByPid: targets.categoryByPid,
          includeGpu,
          sampler,
          intervalMs,
        });
      } catch {
        // Sampling errors are recorded inside sampleNow and must never crash the driver.
      } finally {
        samplingInFlight = false;
      }
    };
    samplerTimer = setInterval(step, intervalMs);
    samplerTimer.unref?.();
    return step();
  }

  function stopSampling() {
    if (samplerTimer) {
      clearInterval(samplerTimer);
      samplerTimer = null;
    }
  }

  function summarizeResources(driftOptions) {
    const valid = resourceSamples.filter((s) => s.samplingStatus !== "error");
    const samplingErrors = resourceSamples.filter((s) => s.samplingStatus === "error").length;

    const privateWs = valid
      .filter((s) => s.physicalRam?.privateWorkingSetComplete !== false)
      .map((s) => s.physicalRam?.privateWorkingSetBytes)
      .filter((v) => v !== null && v !== undefined);
    const privateCommit = valid
      .map((s) => s.physicalRam?.privateCommitBytes)
      .filter((v) => v !== null && v !== undefined);
    const cpu = valid.map((s) => s.cpuPercent).filter((v) => v !== null && v !== undefined);
    const gpu = valid
      .map((s) => s.gpu?.dedicatedBytes)
      .filter((v) => v !== null && v !== undefined);

    const byCategory = {};
    for (const cat of RESOURCE_CATEGORIES) {
      byCategory[cat] = {
        privateWorkingSetBytes: computeStats(
          valid.map((s) => s.byCategory[cat]?.privateWorkingSetBytes)
        ),
        privateCommitBytes: computeStats(
          valid.map((s) => s.byCategory[cat]?.privateCommitBytes)
        ),
        maxProcessCount: valid.reduce(
          (m, s) => Math.max(m, s.byCategory[cat]?.processCount ?? 0),
          0
        ),
      };
    }

    return {
      sampleCount: resourceSamples.length,
      validSampleCount: valid.length,
      samplingErrors,
      physicalRam: {
        privateWorkingSetBytes: computeStats(privateWs),
        privateCommitBytes: computeStats(privateCommit),
        stabilizedAt30sBytes: computeStabilizedValue(valid, 30, 5),
        stabilizedAt120sBytes: computeStabilizedValue(valid, 120, 5),
      },
      cpuPercent: computeStats(cpu),
      gpu: {
        dedicatedBytes: computeStats(gpu),
        includedInPhysicalRam: false,
      },
      byCategory,
      drift: computeMemoryDrift(valid, driftOptions),
    };
  }

  function finalize({ integrity = null, driftOptions = {}, notes = [] } = {}) {
    stopSampling();
    const endedAtMs = Date.now();
    const interactionSummary = {};
    for (const [kind, values] of interactions) {
      interactionSummary[kind] = computeStats(values);
    }

    const report = {
      ...metadata,
      endedAt: new Date(endedAtMs).toISOString(),
      durationSec: round2((endedAtMs - startedAtMs) / 1000),
      telemetry: {
        ...telemetry.stats(),
        transitionCounts,
        errorCounts,
        agentBytes,
      },
      interactions: interactionSummary,
      resources: summarizeResources(driftOptions),
      integrity,
      notes: notes.map((n) => sanitizeTelemetryValue(n)),
    };

    if (outputDir) {
      writeFileSync(join(outputDir, "report.json"), JSON.stringify(report, null, 2), "utf8");
    }
    return report;
  }

  return {
    metadata,
    telemetry,
    recordTransition,
    recordInteraction,
    recordResourceSample,
    sampleNow,
    startSampling,
    stopSampling,
    getSamples() {
      return [...resourceSamples];
    },
    finalize,
  };
}
