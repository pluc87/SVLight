#!/usr/bin/env node
/**
 * Prépare un dépôt Git temporaire, un profil VSLIGHT_DATA_DIR isolé et les variables
 * d'environnement VSLIGHT_* pointant vers les simulateurs CLI hors dépôt.
 * Réutilisable directement par le lot PERFORMANCES (FIL-3) et les essais manuels SVLight.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTempSandbox } from "./lib/sandbox.mjs";

export function prepareSvlightSimEnvironment(options = {}) {
  const sandbox = createTempSandbox({
    keepSandbox: true,
    includeSecondary: options.includeSecondary !== false,
    includeSynthetic: Boolean(options.includeSynthetic),
    syntheticFiles: options.syntheticFiles,
    preTrustTempRepos: Boolean(options.preTrustTempRepos),
    codexMode: options.codexMode || "endurance",
    seed: options.seed ?? 13122026,
    outputDir: options.outputDir,
  });

  const envVars = {
    VSLIGHT_DATA_DIR: sandbox.dataDir,
    VSLIGHT_CODEX: sandbox.launchers["codex-sim"],
    VSLIGHT_CLAUDE_ACP: sandbox.launchers["claude-acp-sim"],
    VSLIGHT_CLAUDE: sandbox.launchers["claude-acp-sim"],
    VSLIGHT_VIBE_ACP: sandbox.launchers["vibe-acp-sim"],
    VSLIGHT_VIBE: sandbox.launchers["vibe-acp-sim"],
    VSLIGHT_OPENCODE: sandbox.launchers["opencode-sim"],
    VSLIGHT_ZCODE: sandbox.launchers["zcode-sim"],
    SVLIGHT_SIM_STATE_DIR: `${sandbox.profileDir}/sim-state`,
    SVLIGHT_SIM_SEED: String(options.seed ?? 13122026),
    SIM_SEED: String(options.seed ?? 13122026),
    SIM_LOG: `${sandbox.outputDir}/sim-codex.jsonl`,
  };

  return {
    root: sandbox.root,
    primaryRepo: sandbox.primaryRepo,
    secondaryRepo: sandbox.secondaryRepo,
    syntheticRepo: sandbox.syntheticRepo,
    dataDir: sandbox.dataDir,
    binDir: sandbox.binDir,
    envVars,
    cleanup: () => sandbox.cleanup(),
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const includeSynthetic = args.includes("--synthetic");
  const preTrustTempRepos = args.includes("--trust");
  const codexMode = args.includes("--common-codex") ? "bench-common" : "endurance";
  const formatPs = args.includes("--powershell");
  const env = prepareSvlightSimEnvironment({ includeSynthetic, preTrustTempRepos, codexMode });
  if (formatPs) {
    for (const [k, v] of Object.entries(env.envVars)) {
      console.log(`$env:${k} = '${v.replace(/'/g, "''")}'`);
    }
    console.log(`# Dépôt temporaire prêt : ${env.primaryRepo}`);
  } else {
    console.log(JSON.stringify(env, null, 2));
  }
}
