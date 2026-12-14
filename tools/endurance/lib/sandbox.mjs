import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ENDURANCE_ROOT = resolve(HERE, "..");
export const SIMULATORS_DIR = join(ENDURANCE_ROOT, "simulators");
export const BENCH_SIMULATORS = {
  codex: resolve(ENDURANCE_ROOT, "..", "bench", "sim-codex.mjs"),
  traffic: resolve(ENDURANCE_ROOT, "..", "bench", "sim-traffic.mjs"),
};

/**
 * Pre-creates SVLight's trust marker strictly inside a temporary VSLIGHT_DATA_DIR
 * (mirrors workspace::version() = SHA-256 of canonical UTF-8 path, matching tools/bench/fixtures.ps1).
 */
export function writeTempTrustMarker(tempDataDir, tempRepoRoot) {
  const canonical = realpathSync.native ? realpathSync.native(tempRepoRoot) : resolve(tempRepoRoot);
  const hash = createHash("sha256").update(Buffer.from(canonical, "utf8")).digest("hex");
  const trustDir = join(tempDataDir, "trusted-workspaces");
  mkdirSync(trustDir, { recursive: true });
  const marker = join(trustDir, hash);
  writeFileSync(marker, "trusted-workspace-v1", "utf8");
  return marker;
}

function cleanGitEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))
  );
}

function runGit(cwd, ...args) {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Endurance SVLight",
      "-c",
      "user.email=endurance@example.invalid",
      "-c",
      "core.hooksPath=.git/endurance-hooks",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { cwd, env: cleanGitEnv(), stdio: ["ignore", "ignore", "pipe"] }
  );
}

function initPlanningRepo(dir) {
  mkdirSync(dir, { recursive: true });
  runGit(dir, "init", "--template=", "-b", "main");
  writeFileSync(
    join(dir, "package.json"),
    '{"type":"module","name":"endurance-planning","private":true}\n',
    "utf8"
  );
  writeFileSync(
    join(dir, "README.md"),
    "# Dépôt temporaire d’endurance SVLight\n\nGénéré automatiquement pour les tests simulés.\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "creneaux.js"),
    "export function importer(lignes) {\n  return new Map(lignes.map((l) => [l.date, l]));\n}\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "notes.md"),
    "Brouillon local initial à préserver pendant les essais.\n",
    "utf8"
  );
  runGit(dir, "add", ".");
  runGit(dir, "commit", "--no-gpg-sign", "-m", "Initialiser le dépôt temporaire d’endurance");
}

function initSecondaryRepo(dir) {
  mkdirSync(dir, { recursive: true });
  runGit(dir, "init", "--template=", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Dépôt secondaire temporaire\n", "utf8");
  writeFileSync(join(dir, "service.js"), "export const version = '0.0.1-sim';\n", "utf8");
  runGit(dir, "add", ".");
  runGit(dir, "commit", "--no-gpg-sign", "-m", "Initialiser le dépôt secondaire");
}

function initSyntheticRepo(dir, fileCount = 40) {
  mkdirSync(dir, { recursive: true });
  runGit(dir, "init", "--template=", "-b", "main");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Projet synthétique temporaire\n", "utf8");
  for (let i = 0; i < fileCount; i++) {
    writeFileSync(
      join(dir, "src", `module-${String(i).padStart(3, "0")}.js`),
      `export const id = ${i};\nexport function compute(x) { return x + ${i}; }\n`,
      "utf8"
    );
  }
  runGit(dir, "add", ".");
  runGit(dir, "commit", "--no-gpg-sign", "-m", "Initialiser le projet synthétique");
}

/**
 * Generates platform-native simulator wrappers in a directory strictly OUTSIDE
 * any temporary repository, matching SVLight's `checked_executable` security rule.
 */
function createExternalShims(binDir, options = {}) {
  mkdirSync(binDir, { recursive: true });
  const nodeBin = process.execPath;
  const codexScript =
    options.codexMode === "bench-common" && existsSync(BENCH_SIMULATORS.codex)
      ? BENCH_SIMULATORS.codex
      : join(SIMULATORS_DIR, "codex-sim.mjs");
  const specs = [
    { name: "codex-sim", script: codexScript, agent: null },
    { name: "claude-acp-sim", script: join(SIMULATORS_DIR, "acp-sim.mjs"), agent: "claude" },
    { name: "vibe-acp-sim", script: join(SIMULATORS_DIR, "acp-sim.mjs"), agent: "vibe" },
    { name: "opencode-sim", script: join(SIMULATORS_DIR, "acp-sim.mjs"), agent: "opencode" },
    { name: "zcode-sim", script: join(SIMULATORS_DIR, "zcode-sim.mjs"), agent: null },
  ];

  const launchers = {};
  for (const spec of specs) {
    if (process.platform === "win32") {
      const cmdPath = join(binDir, `${spec.name}.cmd`);
      const lines = ["@echo off", "setlocal"];
      if (spec.agent) lines.push(`set "SVLIGHT_SIM_AGENT=${spec.agent}"`);
      lines.push(`"${nodeBin}" "${spec.script}" %*`);
      writeFileSync(cmdPath, `${lines.join("\r\n")}\r\n`, "utf8");
      launchers[spec.name] = cmdPath;
    } else {
      const shPath = join(binDir, spec.name);
      const lines = ["#!/usr/bin/env sh"];
      if (spec.agent) lines.push(`export SVLIGHT_SIM_AGENT="${spec.agent}"`);
      lines.push(`exec "${nodeBin}" "${spec.script}" "$@"`);
      writeFileSync(shPath, `${lines.join("\n")}\n`, "utf8");
      chmodSync(shPath, 0o755);
      launchers[spec.name] = shPath;
    }
  }
  return launchers;
}

export function createTempSandbox(options = {}) {
  const prefix = options.prefix || "svlight-endurance-";
  const root = mkdtempSync(join(tmpdir(), prefix));
  const reposDir = join(root, "repos");
  const primaryRepo = join(reposDir, "planning");
  const secondaryRepo = join(reposDir, "secondary");
  const syntheticRepo = join(reposDir, "synthetic");
  const dataDir = join(root, "vslight-data");
  const profileDir = join(root, "profile");
  const binDir = join(root, "bin");
  const outputDir = options.outputDir ? resolve(options.outputDir) : join(root, "output");

  mkdirSync(reposDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(outputDir, { recursive: true });

  initPlanningRepo(primaryRepo);
  if (options.includeSecondary !== false) {
    initSecondaryRepo(secondaryRepo);
  }
  if (options.includeSynthetic) {
    initSyntheticRepo(syntheticRepo, Number(options.syntheticFiles) || 40);
  }

  const launchers = createExternalShims(binDir, { codexMode: options.codexMode });
  const profileHomes = {
    codex: join(profileDir, "codex"),
    claude: join(profileDir, "claude"),
    vibe: join(profileDir, "vibe"),
    zcode: join(profileDir, "zcode"),
    opencodeData: join(profileDir, "opencode", "data"),
    opencodeConfig: join(profileDir, "opencode", "config"),
    opencodeCache: join(profileDir, "opencode", "cache"),
    opencodeState: join(profileDir, "opencode", "state"),
  };
  for (const dir of Object.values(profileHomes)) {
    mkdirSync(dir, { recursive: true });
  }

  const simAuditFile = join(outputDir, "sim-audit.ndjson");

  function agentEnv(extra = {}) {
    const clean = { ...process.env };
    // Never leak real provider API keys into simulated profiles.
    for (const key of [
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "MISTRAL_API_KEY",
      "ZCODE_CREDENTIALS_FILE",
    ]) {
      delete clean[key];
    }
    return {
      ...clean,
      VSLIGHT_DATA_DIR: dataDir,
      VSLIGHT_CODEX: launchers["codex-sim"],
      VSLIGHT_CLAUDE_ACP: launchers["claude-acp-sim"],
      VSLIGHT_CLAUDE: launchers["claude-acp-sim"],
      VSLIGHT_VIBE_ACP: launchers["vibe-acp-sim"],
      VSLIGHT_VIBE: launchers["vibe-acp-sim"],
      VSLIGHT_OPENCODE: launchers["opencode-sim"],
      VSLIGHT_ZCODE: launchers["zcode-sim"],
      CODEX_HOME: profileHomes.codex,
      CLAUDE_CONFIG_DIR: profileHomes.claude,
      VIBE_HOME: profileHomes.vibe,
      ZCODE_DATA_BASE_DIR: profileHomes.zcode,
      XDG_DATA_HOME: profileHomes.opencodeData,
      XDG_CONFIG_HOME: profileHomes.opencodeConfig,
      XDG_CACHE_HOME: profileHomes.opencodeCache,
      XDG_STATE_HOME: profileHomes.opencodeState,
      SVLIGHT_SIM_STATE_DIR: join(profileDir, "sim-state"),
      SVLIGHT_SIM_AUDIT_FILE: simAuditFile,
      SVLIGHT_SIM_SEED: String(options.seed ?? 13122026),
      SIM_SEED: String(options.seed ?? 13122026),
      SIM_LOG: join(outputDir, "sim-codex.jsonl"),
      ...extra,
    };
  }

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (options.keepSandbox) return;
    if (existsSync(root)) {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  }

  const trustMarkers = [];
  if (options.preTrustTempRepos) {
    trustMarkers.push(writeTempTrustMarker(dataDir, primaryRepo));
    if (options.includeSecondary !== false) {
      trustMarkers.push(writeTempTrustMarker(dataDir, secondaryRepo));
    }
    if (options.includeSynthetic) {
      trustMarkers.push(writeTempTrustMarker(dataDir, syntheticRepo));
    }
  }

  return {
    root,
    primaryRepo,
    secondaryRepo: options.includeSecondary !== false ? secondaryRepo : null,
    syntheticRepo: options.includeSynthetic ? syntheticRepo : null,
    dataDir,
    profileDir,
    profileHomes,
    binDir,
    outputDir,
    launchers,
    simAuditFile,
    trustMarkers,
    agentEnv,
    cleanup,
  };
}
