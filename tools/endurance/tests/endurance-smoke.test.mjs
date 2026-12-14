import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { runEnduranceCampaign } from "../runner.mjs";
import { prepareSvlightSimEnvironment } from "../svlight-sim-env.mjs";

test("les campagnes longues (20m, 2h, 8h, 24h) sont bloquées sans --confirm-long-run et supportent --dry-run", async () => {
  for (const id of ["20m", "2h", "8h-steady", "8h-chaos", "24h"]) {
    const dry = await runEnduranceCampaign({ campaign: id, dryRun: true, seed: 99 });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.campaign.id, id);
    assert.ok(dry.campaign.effectiveDurationSec >= 1200);

    await assert.rejects(
      () => runEnduranceCampaign({ campaign: id, seed: 99 }),
      /--confirm-long-run/
    );
  }
});

test("la campagne courte smoke réussit de bout en bout (client + journal agents + 0 orphelin + télémétrie purgée)", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "svlight-smoke-report-"));
  try {
    const report = await runEnduranceCampaign({
      campaign: "smoke",
      seed: 13122026,
      outputDir: outDir,
    });
    assert.equal(report.integrity.passed, true);
    assert.equal(report.integrity.missingIds.length, 0);
    assert.equal(report.integrity.duplicateDeliveries.length, 0);
    assert.equal(report.integrity.wrongThreadAttributions.length, 0);
    assert.equal(report.integrity.orphanProcesses.length, 0);
    assert.equal(report.integrity.journalVerification.passed, true);
    assert.equal(report.integrity.journalVerification.lost.length, 0);
    assert.equal(report.integrity.journalVerification.duplicates.length, 0);
    assert.equal(report.integrity.journalVerification.misrouted.length, 0);
    assert.ok(report.resources.validSampleCount >= 1);

    // Vérifie que la télémétrie sur disque ne contient aucun prompt brut ni chemin privé
    const telemetryText = readFileSync(join(outDir, "telemetry.ndjson"), "utf8");
    assert.doesNotMatch(telemetryText, /Travail simulé déterministe/);
    assert.doesNotMatch(telemetryText, /\[SIM:/);
    assert.ok(existsSync(join(outDir, "report.json")));
    assert.ok(existsSync(join(outDir, "resource-samples.ndjson")));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("le programme 8h-chaos accéléré (--time-scale 3600, 2 s) exerce les incidents protocole et déclare honnêtement ceux propres à l'interface", async () => {
  const report = await runEnduranceCampaign({
    campaign: "8h-chaos",
    timeScale: 3600,
    durationSec: 2,
    postStopWaitSec: 0.2,
    seed: 20261213,
  });
  assert.equal(report.integrity.passed, true);
  assert.equal(report.integrity.journalVerification.passed, true);
  assert.equal(report.integrity.orphanProcesses.length, 0);
  const sustained = report.integrity.scenarioChecks.find((c) => c.id === "sustained-8h-chaos");
  assert.ok(sustained?.passed);
  assert.ok(Array.isArray(sustained.incidents) && sustained.incidents.length > 0);
  // Au moins un incident protocole exercé (ex. h0_mixed_payloads), et les incidents purement UI déclarés non exercés
  assert.ok(sustained.incidents.some((i) => i.actionsRun.length > 0));
  assert.ok(sustained.incidents.some((i) => i.notExercised === true));
});

test("svlight-sim-env prépare un environnement isolé avec shims hors dépôt et marqueur de confiance temporaire", () => {
  const env = prepareSvlightSimEnvironment({ preTrustTempRepos: true, includeSynthetic: true });
  try {
    assert.ok(existsSync(env.primaryRepo));
    assert.ok(existsSync(env.secondaryRepo));
    assert.ok(existsSync(env.syntheticRepo));
    for (const key of ["VSLIGHT_CODEX", "VSLIGHT_CLAUDE_ACP", "VSLIGHT_VIBE_ACP", "VSLIGHT_OPENCODE", "VSLIGHT_ZCODE"]) {
      const exe = env.envVars[key];
      assert.ok(existsSync(exe), `${key} doit exister`);
      // L'exécutable doit être strictement hors du dépôt temporaire (règle checked_executable de SVLight).
      const rel = relative(env.primaryRepo, exe);
      assert.ok(rel.startsWith(".."), `${key} doit être hors du dépôt`);
    }
    assert.ok(existsSync(join(env.dataDir, "trusted-workspaces")));
  } finally {
    // prepareSvlightSimEnvironment sets keepSandbox=true by default; remove explicitly in test.
    rmSync(env.root, { recursive: true, force: true });
  }
});
