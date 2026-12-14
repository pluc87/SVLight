#!/usr/bin/env node
/**
 * Pilote d'endurance sur le véritable binaire SVLight (voie 2 : WebView2 DevTools IPC).
 *
 * Règles de sécurité strictes :
 * - N'exécute jamais si le banc de comparaison FIL-3 (run-bench.ps1 / run-passage.ps1) est actif
 *   (sauf --allow-concurrent-bench explicite).
 * - Ne touche qu'à une copie temporaire de svlight.exe, dans un dépôt et un profil temporaires
 *   (VSLIGHT_DATA_DIR + trusted-workspaces temporaire + simulateurs hors dépôt).
 * - Ne ferme jamais aucune fenêtre SVLight préexistante : seul le PID lancé par ce pilote
 *   (vérifié par StartTime) est arrêté.
 * - Aucun appel réseau/payant, aucune modification de l'application ni de la CI.
 * - Distingue explicitement les routes IPC applicatives appelées (desktop_request)
 *   des interactions graphiques DOM/clavier/souris (aucune dans ce pilote).
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createMetricsCollector, reconcileIntegrity } from "./lib/metrics-interface.mjs";
import {
  aggregateResourceSample,
  findOrphanProcesses,
  queryProcessTree,
} from "./lib/process-sampler.mjs";
import { extractEnduranceAcks, linkedMessageMarker } from "./lib/protocol-clients.mjs";
import { createTempSandbox } from "./lib/sandbox.mjs";
import { readAuditJournal, reconcilePlanWithJournal } from "./lib/verify.mjs";
import { sleep } from "./simulators/sim-engine.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_BINARY = join(REPO_ROOT, "src-tauri", "target", "release", "svlight.exe");

export async function detectActiveBenchProcesses() {
  if (process.platform !== "win32") return [];
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$hits = Get-CimInstance Win32_Process | Where-Object {",
    "  $_.ProcessId -ne $PID -and $_.CommandLine -match 'run-bench\\.ps1|run-passage\\.ps1|drive-svlight\\.mjs|drive-vscode\\.mjs'",
    "} | Select-Object ProcessId, Name, CommandLine",
    "@($hits) | ConvertTo-Json -Compress",
  ].join("\n");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 10_000, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((p) => p && Number(p.ProcessId) !== process.pid)
      .map((p) => ({
        pid: Number(p.ProcessId),
        name: String(p.Name || ""),
        commandLine: String(p.CommandLine || "").slice(0, 200),
      }));
  } catch {
    return [];
  }
}

async function snapshotSvlightProcesses() {
  if (process.platform !== "win32") return [];
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$list = Get-Process -Name 'svlight*' | ForEach-Object {",
    "  [pscustomobject]@{ pid = [int]$_.Id; name = [string]$_.ProcessName; startTime = $_.StartTime.ToUniversalTime().ToString('o') }",
    "}",
    "@($list) | ConvertTo-Json -Compress",
  ].join("\n");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 10_000, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

async function getProcessStartTimeIso(pid) {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`,
      ],
      { timeout: 8_000, windowsHide: true }
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function stopTrackedSvlightRoot(pid, expectedStartIso) {
  if (!Number.isInteger(pid) || pid <= 0) return "PID invalide";
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Déjà arrêté
    }
    return `PID ${pid} arrêté.`;
  }
  const safeIso = String(expectedStartIso || "").replace(/'/g, "");
  // Vérifie le StartTime avant tout arrêt, puis utilise taskkill /T /F (compatible PowerShell 5.1 et 7).
  const script = [
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    "if (-not $p) { 'deja absent'; exit 0 }",
    "$cur = $p.StartTime.ToUniversalTime().ToString('o')",
    safeIso ? `if ($cur -ne '${safeIso}') { 'PID reutilise : non tue'; exit 0 }` : "",
    `& taskkill.exe /PID ${pid} /T /F 2>&1 | Out-Null`,
    "$p.WaitForExit(15000) | Out-Null",
    `'PID ${pid} termine'`,
  ].join("\n");
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: 20_000, windowsHide: true }
    );
    return stdout.trim();
  } catch (err) {
    return `Arrêt PID ${pid} : ${err?.message || String(err)}`;
  }
}

function findFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function snapshotBinary(sourcePath, targetDir) {
  if (!existsSync(sourcePath)) {
    throw new Error(`Binaire SVLight introuvable : ${sourcePath}`);
  }
  const bytes = readFileSync(sourcePath);
  if (bytes.length < 2 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    throw new Error("Le binaire SVLight n'a pas d'en-tête PE (MZ) valide.");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const targetPath = join(targetDir, `svlight-endurance-${sha256.slice(0, 12)}.exe`);
  copyFileSync(sourcePath, targetPath);
  return { targetPath, sha256, bytes: bytes.length };
}

async function waitForDevToolsPage(port, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page =
        targets.find((t) => t.type === "page" && /tauri\.localhost|index\.html/.test(t.url || "")) ||
        targets.find((t) => t.type === "page");
      if (page?.webSocketDebuggerUrl) return page;
      lastError = `cibles=${targets.map((t) => `${t.type}:${t.url}`).join("|").slice(0, 200)}`;
    } catch (err) {
      lastError = String(err);
    }
    await sleep(200);
  }
  throw new Error(`Page WebView2 DevTools introuvable sur le port ${port} (${lastError}).`);
}

function connectCdp(wsUrl) {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.onopen = () =>
      resolveConn({
        send(method, params = {}) {
          const id = ++seq;
          ws.send(JSON.stringify({ id, method, params }));
          return new Promise((res, rej) => pending.set(id, { res, rej }));
        },
        close() {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        },
      });
    ws.onerror = () => rejectConn(new Error("WebSocket WebView2 en erreur."));
    ws.onclose = () => {
      for (const [, { rej }] of pending) {
        rej(new Error("WebSocket WebView2 fermé."));
      }
      pending.clear();
    };
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    };
  });
}

function buildPrompt(messageId, attemptId, directive = {}, body = "Essai réel SVLight.") {
  const tag = JSON.stringify({ id: messageId, attemptId, ...directive });
  return [
    "SVLight · échange entre agents · endurance-reel",
    "",
    linkedMessageMarker(messageId, attemptId),
    "",
    `${body} [SIM:${tag}]`,
  ].join("\n");
}

export async function runRealSvlightSmoke(options = {}) {
  const seed = options.seed ?? 13122026;
  const binaryPath = options.binaryPath || DEFAULT_BINARY;

  if (!options.allowConcurrentBench) {
    const activeBench = await detectActiveBenchProcesses();
    if (activeBench.length > 0) {
      return {
        blockedByBench: true,
        reason:
          "Un banc de comparaison FIL-3 (run-bench.ps1 / run-passage.ps1) est actuellement en cours. " +
          "Attends sa fin ou passe --allow-concurrent-bench pour éviter toute perturbation des mesures.",
        activeBench,
      };
    }
  }

  const guardBefore = await snapshotSvlightProcesses();
  const sandbox = createTempSandbox({
    prefix: "svlight-real-endurance-",
    outputDir: options.outputDir,
    keepSandbox: Boolean(options.keepSandbox),
    includeSecondary: false,
    includeSynthetic: false,
    preTrustTempRepos: true,
    seed,
  });

  const binary = snapshotBinary(binaryPath, sandbox.binDir);
  const port = await findFreePort();

  const collector = createMetricsCollector({
    suite: "endurance-real-svlight",
    scenario: "real-smoke",
    campaignProfile: "real-smoke",
    repoRoot: REPO_ROOT,
    outputDir: options.outputDir ? resolve(options.outputDir) : sandbox.outputDir,
    seed,
    config: {
      target: "svlight.exe",
      targetSha256: binary.sha256,
      resourceSampleScope: "svlight-process-tree",
      pilotingMode: "webview2-devtools-ipc",
      uiInteractionsTested: [],
    },
  });

  const ipcRoutesTested = new Set();
  const observedTreePids = new Set();
  const expected = [];
  const observed = [];
  const journalPlan = [];
  const scenarioChecks = [];
  const previousCpu = new Map();
  let msgSeq = 0;

  const nextIds = (prefix) => {
    const n = ++msgSeq;
    return {
      messageId: `${prefix}-m${String(n).padStart(4, "0")}`,
      attemptId: `real-att-${n}-1`,
    };
  };

  let child = null;
  let rootPid = null;
  let rootStartIso = null;
  let cdp = null;
  let sampleTimer = null;
  let samplingBusy = false;

  const takeTreeSample = async () => {
    if (!rootPid || samplingBusy) return;
    samplingBusy = true;
    try {
      const raw = await queryProcessTree([rootPid]);
      for (const pid of raw.treePids || []) observedTreePids.add(pid);
      const sample = aggregateResourceSample(raw, {
        elapsedSec: (Date.now() - Date.parse(collector.metadata.startedAt)) / 1000,
        previousCpu,
        intervalMs: 1000,
      });
      collector.recordResourceSample(sample);
    } finally {
      samplingBusy = false;
    }
  };

  try {
    const launchStart = Date.now();
    const env = sandbox.agentEnv({
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    });

    child = spawn(binary.targetPath, [sandbox.primaryRepo], {
      cwd: sandbox.primaryRepo,
      env,
      stdio: "ignore",
      windowsHide: false,
    });
    rootPid = child.pid;
    observedTreePids.add(rootPid);
    await sleep(300);
    rootStartIso = await getProcessStartTimeIso(rootPid);

    const page = await waitForDevToolsPage(port, 45_000);
    cdp = await connectCdp(page.webSocketDebuggerUrl);
    await cdp.send("Runtime.enable", {});

    const evalPage = async (expression) => {
      const res = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (res.exceptionDetails) {
        const exc = res.exceptionDetails.exception;
        const desc =
          (typeof exc?.value === "string" && exc.value) ||
          exc?.description ||
          res.exceptionDetails.text ||
          JSON.stringify(res.exceptionDetails).slice(0, 300);
        throw new Error(desc);
      }
      return res.result?.value;
    };

    // Wait for Tauri internals
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      const ok = await evalPage(
        "typeof window.__TAURI_INTERNALS__ !== 'undefined' && typeof window.__TAURI_INTERNALS__.invoke === 'function'"
      );
      if (ok === true) break;
      await sleep(150);
    }
    const startupMs = Date.now() - launchStart;
    collector.recordInteraction({ kind: "startup", durationMs: startupMs });

    // Attach real-time vslight-event listener inside WebView2
    await evalPage(`(async () => {
      window.__svlightEnduranceEvents = [];
      const meta = window.__TAURI_INTERNALS__.metadata || {};
      const label = (meta.currentWebview && meta.currentWebview.label) || (meta.currentWindow && meta.currentWindow.label) || "main";
      const handler = window.__TAURI_INTERNALS__.transformCallback((evt) => {
        window.__svlightEnduranceEvents.push({ at: Date.now(), payload: evt && evt.payload ? evt.payload : evt });
      });
      await window.__TAURI_INTERNALS__.invoke("plugin:event|listen", {
        event: "vslight-event",
        target: { kind: "WebviewWindow", label },
        handler,
      });
      return label;
    })()`);

    const invokeRoute = async (route, params = {}, body = {}) => {
      ipcRoutesTested.add(route);
      const payload = JSON.stringify({ route, params, body });
      return evalPage(`window.__TAURI_INTERNALS__.invoke('desktop_request', ${payload})`);
    };

    const readEvents = async (fromIndex = 0) =>
      evalPage(`window.__svlightEnduranceEvents.slice(${Number(fromIndex)})`);

    const waitEvent = async (fromIndex, predicate, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const list = await readEvents(fromIndex);
        for (let i = 0; i < list.length; i++) {
          if (predicate(list[i].payload)) {
            return { event: list[i], index: fromIndex + i, all: list };
          }
        }
        await sleep(50);
      }
      throw new Error("Délai dépassé en attente d'un événement vslight-event.");
    };

    // Start 1 Hz real process-tree sampling
    await takeTreeSample();
    sampleTimer = setInterval(takeTreeSample, 1000);
    sampleTimer.unref?.();

    // --- Check 0 : info & confiance temporaire ---
    const info = await invokeRoute("info");
    scenarioChecks.push({
      id: "real-svlight-trusted-temp-repo",
      passed: Boolean(info?.trusted),
      detail: `Fenêtre temporaire prête en ${startupMs} ms, trusted=${Boolean(info?.trusted)}.`,
    });

    // --- Check 1 : Codex streaming + réconciliation 4 identifiants (messageId, attemptId, sessionId, turnId) ---
    const codexConn1 = "endurance-codex-1";
    await invokeRoute("codex/start", {}, { connection: codexConn1 });
    await invokeRoute("codex/new");
    const prepared = await invokeRoute("codex/prepare-thread", {}, { title: "Endurance Codex" });
    const codexSession1 = prepared.id;
    {
      const { messageId, attemptId } = nextIds("real-codex-stream");
      const cursor = (await readEvents(0)).length;
      const promptText = buildPrompt(messageId, attemptId, { chunks: 4, chunkDelayMs: 15 });
      const exp = {
        messageId,
        attemptId,
        sessionId: codexSession1,
        turnId: null,
        requireAttemptId: true,
        requireTurnId: true,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        allowedStatuses: ["completed"],
      };
      expected.push(exp);
      const planEntry = {
        messageId,
        attemptId,
        agent: "codex",
        threadAlias: "REAL-CODEX-1",
        sessionId: codexSession1,
        turnId: null,
        expectExecutions: 1,
        expectOutcome: "completed",
      };
      journalPlan.push(planEntry);

      await invokeRoute("codex/prompt", {}, {
        text: promptText,
        expectedSessionId: codexSession1,
        reviewer: "user",
      });
      const done = await waitEvent(
        cursor,
        (p) => p.type === "codex" && p.connection === codexConn1 && p.message?.method === "turn/completed"
      );
      const deltas = done.all
        .filter((e) => e.payload.type === "codex" && e.payload.message?.method === "item/agentMessage/delta")
        .map((e) => e.payload.message.params?.delta || "");
      const turnId = done.event.payload.message?.params?.turn?.id || null;
      exp.turnId = turnId;
      planEntry.turnId = turnId;
      const fullText = deltas.join("");
      const acks = extractEnduranceAcks(fullText);
      const history = await invokeRoute("codex/history", {}, {});

      for (const ack of acks) {
        observed.push({
          messageId: ack.id,
          attemptId: ack.attemptId,
          sessionId: ack.sessionId || codexSession1,
          turnId: ack.turnId || turnId,
          threadAlias: "REAL-CODEX-1",
          agent: "codex",
          status: "completed",
          executed: true,
        });
      }
      collector.recordTransition({
        messageId,
        attemptId,
        turnId,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        fromPhase: "submitting",
        toPhase: "completed",
        bytes: Buffer.byteLength(fullText, "utf8"),
      });

      const historyHasMarker = (history?.messages || []).some(
        (m) => m.role === "user" && String(m.text || "").includes(linkedMessageMarker(messageId, attemptId))
      );
      scenarioChecks.push({
        id: "real-codex-streaming-and-4ids",
        passed: deltas.length === 4 && acks.length === 1 && acks[0].turnId === turnId && historyHasMarker,
        detail: `deltas=${deltas.length}, ack=${acks.length}, turnId concordant=${acks[0]?.turnId === turnId}, historique=${historyHasMarker}.`,
      });
    }

    // --- Check 2 : Autorisation Codex rejouée de bout en bout via codex/approve ---
    {
      const { messageId, attemptId } = nextIds("real-codex-approval");
      const cursor = (await readEvents(0)).length;
      const promptText = buildPrompt(messageId, attemptId, {
        chunks: 2,
        chunkDelayMs: 10,
        approval: { kind: "command", command: "node --test" },
      });
      const exp = {
        messageId,
        attemptId,
        sessionId: codexSession1,
        turnId: null,
        requireAttemptId: true,
        requireTurnId: true,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        allowedStatuses: ["completed"],
      };
      expected.push(exp);
      const planEntry = {
        messageId,
        attemptId,
        agent: "codex",
        threadAlias: "REAL-CODEX-1",
        sessionId: codexSession1,
        turnId: null,
        expectExecutions: 1,
        expectOutcome: "completed",
      };
      journalPlan.push(planEntry);

      await invokeRoute("codex/prompt", {}, {
        text: promptText,
        expectedSessionId: codexSession1,
        reviewer: "user",
      });
      const reqEvt = await waitEvent(
        cursor,
        (p) =>
          p.type === "codex" &&
          p.connection === codexConn1 &&
          p.message?.method === "item/commandExecution/requestApproval"
      );
      const approvalMsg = reqEvt.event.payload.message;
      const offered = approvalMsg.params?.vslightDecisions || [];
      await invokeRoute("codex/approve", {}, {
        connection: codexConn1,
        id: approvalMsg.id,
        decision: "accept",
      });
      const done = await waitEvent(
        reqEvt.index + 1,
        (p) => p.type === "codex" && p.connection === codexConn1 && p.message?.method === "turn/completed"
      );
      const turnId = done.event.payload.message?.params?.turn?.id || null;
      exp.turnId = turnId;
      planEntry.turnId = turnId;
      const deltas = done.all
        .filter((e) => e.payload.type === "codex" && e.payload.message?.method === "item/agentMessage/delta")
        .map((e) => e.payload.message.params?.delta || "");
      const fullText = deltas.join("");
      const acks = extractEnduranceAcks(fullText);
      for (const ack of acks) {
        observed.push({
          messageId: ack.id,
          attemptId: ack.attemptId,
          sessionId: ack.sessionId || codexSession1,
          turnId: ack.turnId || turnId,
          threadAlias: "REAL-CODEX-1",
          agent: "codex",
          status: "completed",
          executed: true,
        });
      }
      scenarioChecks.push({
        id: "real-codex-approval",
        passed: offered.includes("accept") && fullText.includes("[APPROVAL_ACCEPT]") && acks.length === 1,
        detail: `vslightDecisions=${JSON.stringify(offered)}, marqueur [APPROVAL_ACCEPT]=${fullText.includes("[APPROVAL_ACCEPT]")}.`,
      });
    }

    // --- Check 3 : Arrêt propre en cours de flux via codex/interrupt ---
    {
      const { messageId, attemptId } = nextIds("real-codex-interrupt");
      const cursor = (await readEvents(0)).length;
      const promptText = buildPrompt(messageId, attemptId, { chunks: 40, chunkDelayMs: 40 });
      expected.push({
        messageId,
        attemptId,
        sessionId: codexSession1,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        allowedStatuses: ["interrupted"],
      });
      journalPlan.push({
        messageId,
        attemptId,
        agent: "codex",
        threadAlias: "REAL-CODEX-1",
        sessionId: codexSession1,
        expectExecutions: 1,
        expectOutcome: "interrupted",
      });

      await invokeRoute("codex/prompt", {}, {
        text: promptText,
        expectedSessionId: codexSession1,
        reviewer: "user",
      });
      await waitEvent(
        cursor,
        (p) => p.type === "codex" && p.connection === codexConn1 && p.message?.method === "item/agentMessage/delta"
      );
      await invokeRoute("codex/interrupt");
      const done = await waitEvent(
        cursor,
        (p) => p.type === "codex" && p.connection === codexConn1 && p.message?.method === "turn/completed"
      );
      const status = done.event.payload.message?.params?.turn?.status;
      const turnId = done.event.payload.message?.params?.turn?.id || null;
      const idxAfterDone = done.index + 1;
      await sleep(250);
      const trailingDeltas = (await readEvents(idxAfterDone)).filter(
        (e) => e.payload.type === "codex" && e.payload.message?.method === "item/agentMessage/delta"
      ).length;
      observed.push({
        messageId,
        attemptId,
        sessionId: codexSession1,
        turnId,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        status: status === "interrupted" ? "interrupted" : "failed",
        executed: false,
      });
      scenarioChecks.push({
        id: "real-codex-interrupt",
        passed: status === "interrupted" && trailingDeltas === 0,
        detail: `statut=${status}, deltas après arrêt=${trailingDeltas}.`,
      });
    }

    // --- Check 4 : Expiration d'authentification Codex (sans tuer le processus) ---
    {
      const { messageId, attemptId } = nextIds("real-codex-auth");
      expected.push({
        messageId,
        attemptId,
        sessionId: codexSession1,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        allowedStatuses: ["failed_expected"],
      });
      journalPlan.push({
        messageId,
        attemptId,
        agent: "codex",
        threadAlias: "REAL-CODEX-1",
        sessionId: codexSession1,
        expectExecutions: 0,
        expectOutcome: "refused",
      });
      let authErrMsg = "";
      try {
        await invokeRoute("codex/prompt", {}, {
          text: buildPrompt(messageId, attemptId, { authError: true }),
          expectedSessionId: codexSession1,
          reviewer: "user",
        });
      } catch (err) {
        authErrMsg = String(err?.message || err);
      }
      if (/connexion/i.test(authErrMsg)) {
        observed.push({
          messageId,
          attemptId,
          sessionId: codexSession1,
          threadAlias: "REAL-CODEX-1",
          agent: "codex",
          status: "failed_expected",
          executed: false,
        });
      }
      scenarioChecks.push({
        id: "real-codex-auth-expiry",
        passed: /connexion/i.test(authErrMsg),
        detail: `Erreur renvoyée par SVLight : ${authErrMsg.slice(0, 120)}`,
      });
    }

    // --- Check 5 : Panne brutale après acceptation -> codex-disconnected -> redémarrage -> preuve historique -> reprise ---
    {
      const { messageId, attemptId } = nextIds("real-codex-crash");
      const cursor = (await readEvents(0)).length;
      expected.push({
        messageId,
        attemptId,
        sessionId: codexSession1,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        allowedStatuses: ["interrupted"],
      });
      journalPlan.push({
        messageId,
        attemptId,
        agent: "codex",
        threadAlias: "REAL-CODEX-1",
        sessionId: codexSession1,
        expectExecutions: 1,
        expectOutcome: "none",
      });

      const tCrash = Date.now();
      await invokeRoute("codex/prompt", {}, {
        text: buildPrompt(messageId, attemptId, { crash: "after_accept", exitCode: 137 }),
        expectedSessionId: codexSession1,
        reviewer: "user",
      });
      const disc = await waitEvent(
        cursor,
        (p) => p.type === "codex-disconnected" && p.connection === codexConn1,
        10_000
      );
      const detectMs = disc.event.at - tCrash;
      collector.recordInteraction({ kind: "crash_detection", durationMs: detectMs, agent: "codex" });

      // Redémarrage propre + réouverture du fil + contrôle historique (preuve sans réexécution)
      const codexConn2 = "endurance-codex-2";
      await invokeRoute("codex/start", {}, { connection: codexConn2 });
      const reopened = await invokeRoute("codex/open", {}, { id: codexSession1, archived: false });
      const history = await invokeRoute("codex/history", {}, {});
      const marker = linkedMessageMarker(messageId, attemptId);
      const matches = (history?.messages || []).filter(
        (m) => m.role === "user" && String(m.text || "").includes(marker)
      );
      if (matches.length === 1) {
        observed.push({
          messageId,
          attemptId,
          sessionId: codexSession1,
          threadAlias: "REAL-CODEX-1",
          agent: "codex",
          status: "interrupted",
          executed: false,
        });
      }

      // Nouveau message après reprise sur le même fil
      const follow = nextIds("real-codex-after-resume");
      const c2 = (await readEvents(0)).length;
      const followExp = {
        messageId: follow.messageId,
        attemptId: follow.attemptId,
        sessionId: codexSession1,
        turnId: null,
        requireAttemptId: true,
        requireTurnId: true,
        threadAlias: "REAL-CODEX-1",
        agent: "codex",
        allowedStatuses: ["completed"],
      };
      expected.push(followExp);
      const followPlan = {
        messageId: follow.messageId,
        attemptId: follow.attemptId,
        agent: "codex",
        threadAlias: "REAL-CODEX-1",
        sessionId: codexSession1,
        turnId: null,
        expectExecutions: 1,
        expectOutcome: "completed",
      };
      journalPlan.push(followPlan);
      await invokeRoute("codex/prompt", {}, {
        text: buildPrompt(follow.messageId, follow.attemptId, { chunks: 2, chunkDelayMs: 10 }),
        expectedSessionId: codexSession1,
        reviewer: "user",
      });
      const followDone = await waitEvent(
        c2,
        (p) => p.type === "codex" && p.connection === codexConn2 && p.message?.method === "turn/completed"
      );
      const followTurnId = followDone.event.payload.message?.params?.turn?.id || null;
      followExp.turnId = followTurnId;
      followPlan.turnId = followTurnId;
      const followText = followDone.all
        .filter((e) => e.payload.type === "codex" && e.payload.message?.method === "item/agentMessage/delta")
        .map((e) => e.payload.message.params?.delta || "")
        .join("");
      for (const ack of extractEnduranceAcks(followText)) {
        observed.push({
          messageId: ack.id,
          attemptId: ack.attemptId,
          sessionId: ack.sessionId || codexSession1,
          turnId: ack.turnId || followTurnId,
          threadAlias: "REAL-CODEX-1",
          agent: "codex",
          status: "completed",
          executed: true,
        });
      }
      await invokeRoute("codex/stop");

      scenarioChecks.push({
        id: "real-codex-crash-resume",
        passed: detectMs < 10_000 && reopened?.id === codexSession1 && matches.length === 1 && followText.includes(follow.messageId),
        detail: `détection=${detectMs}ms (<10s), fil rouvert=${reopened?.id === codexSession1}, preuve historique unique=${matches.length === 1}, reprise OK.`,
      });
    }

    // --- Check 6 : Adaptateurs ACP et ZCode à travers le vrai binaire SVLight ---
    {
      let allAdaptersOk = true;
      const adapterDetails = [];
      for (const agent of ["claude", "vibe", "opencode", "zcode"]) {
        const conn = `endurance-${agent}`;
        await invokeRoute(`${agent}/start`, {}, { connection: conn });
        const opened = await invokeRoute(`${agent}/new`, {}, {});
        const sid = opened.sessionId;
        const { messageId, attemptId } = nextIds(`real-${agent}`);
        const exp = {
          messageId,
          attemptId,
          sessionId: sid,
          turnId: null,
          requireAttemptId: true,
          requireTurnId: false,
          threadAlias: `REAL-${agent.toUpperCase()}`,
          agent,
          allowedStatuses: ["completed"],
        };
        expected.push(exp);
        const planEntry = {
          messageId,
          attemptId,
          agent,
          threadAlias: `REAL-${agent.toUpperCase()}`,
          sessionId: sid,
          expectExecutions: 1,
          expectOutcome: "completed",
        };
        journalPlan.push(planEntry);

        const res = await invokeRoute(`${agent}/prompt`, {}, {
          text: buildPrompt(messageId, attemptId, { chunks: 3, chunkDelayMs: 10 }),
          expectedSessionId: sid,
        });
        const replyText = Array.isArray(res?.vslightReply) ? res.vslightReply.join("") : "";
        const acks = extractEnduranceAcks(replyText);
        if (acks.length !== 1 || acks[0].sessionId !== sid) allAdaptersOk = false;
        for (const ack of acks) {
          observed.push({
            messageId: ack.id,
            attemptId: ack.attemptId,
            sessionId: ack.sessionId || sid,
            turnId: ack.turnId || res?.turnId || null,
            threadAlias: `REAL-${agent.toUpperCase()}`,
            agent,
            status: "completed",
            executed: true,
          });
        }

        // Vérifie aussi l'expiration de connexion ZCode (loginRequired) à travers zcode_protocol.rs
        if (agent === "zcode") {
          const authIds = nextIds("real-zcode-auth");
          expected.push({
            messageId: authIds.messageId,
            attemptId: authIds.attemptId,
            sessionId: sid,
            threadAlias: "REAL-ZCODE",
            agent: "zcode",
            allowedStatuses: ["failed_expected"],
          });
          journalPlan.push({
            messageId: authIds.messageId,
            attemptId: authIds.attemptId,
            agent: "zcode",
            threadAlias: "REAL-ZCODE",
            sessionId: sid,
            expectExecutions: 1,
            expectOutcome: "failed",
          });
          const authRes = await invokeRoute("zcode/prompt", {}, {
            text: buildPrompt(authIds.messageId, authIds.attemptId, { authError: true }),
            expectedSessionId: sid,
          });
          if (authRes?.loginRequired !== true) allAdaptersOk = false;
          else {
            observed.push({
              messageId: authIds.messageId,
              attemptId: authIds.attemptId,
              sessionId: sid,
              threadAlias: "REAL-ZCODE",
              agent: "zcode",
              status: "failed_expected",
              executed: false,
            });
          }
        }

        await invokeRoute(`${agent}/stop`, {}, {});
        adapterDetails.push(`${agent}:ok`);
      }

      scenarioChecks.push({
        id: "real-svlight-acp-and-zcode",
        passed: allAdaptersOk,
        detail: `Adaptateurs traversés via desktop_request : ${adapterDetails.join(", ")} (dont ZCode loginRequired).`,
      });
    }

    // --- Check 7 : 10 fils simultanés dans la même fenêtre (agent/tab/*) + refus explicite du 11e ---
    {
      // Laisse les threads de lecture des adaptateurs arrêtés en Check 6 libérer leurs emplacements.
      await sleep(300);
      const tabRequest = (id, innerRoute, body = {}) =>
        invokeRoute("agent/tab/request", {}, { id, route: innerRoute, body });

      const fleet = [
        "codex", "codex", "claude", "claude", "vibe",
        "vibe", "opencode", "opencode", "zcode", "zcode",
      ];
      const openedTabs = [];
      for (let i = 0; i < fleet.length; i++) {
        const agent = fleet[i];
        const tabId = await invokeRoute("agent/tab/open", {}, { agent });
        const conn = `endurance-tab-${tabId}`;
        await tabRequest(tabId, `${agent}/start`, { connection: conn });
        let sessionId;
        if (agent === "codex") {
          await tabRequest(tabId, "codex/new", {});
          const prep = await tabRequest(tabId, "codex/prepare-thread", { title: `Endurance FIL-${i + 1}` });
          sessionId = prep.id;
        } else {
          const opened = await tabRequest(tabId, `${agent}/new`, {});
          sessionId = opened.sessionId;
        }
        openedTabs.push({ alias: `REAL-FIL-${i + 1}`, agent, tabId, conn, sessionId });
      }

      // Tentative d'ouverture d'un 11e onglet dans la même fenêtre : doit être refusée explicitement.
      let eleventhRefused = false;
      let eleventhError = "";
      try {
        await invokeRoute("agent/tab/open", {}, { agent: "codex" });
      } catch (err) {
        eleventhError = String(err?.message || err);
        eleventhRefused = /10 onglets|limite de 10 agents/i.test(eleventhError);
      }

      // Envoi simultané de 10 tours qui se chevauchent dans la même fenêtre SVLight
      await takeTreeSample();
      const eventCursor = (await readEvents(0)).length;
      const runTabTurn = async (tab) => {
        const { messageId, attemptId } = nextIds(`real-10-${tab.agent}`);
        const promptText = buildPrompt(messageId, attemptId, { chunks: 5, chunkDelayMs: 40 });
        const exp = {
          messageId,
          attemptId,
          sessionId: tab.sessionId,
          turnId: null,
          requireAttemptId: true,
          requireTurnId: tab.agent === "codex",
          threadAlias: tab.alias,
          agent: tab.agent,
          allowedStatuses: ["completed"],
        };
        expected.push(exp);
        const planEntry = {
          messageId,
          attemptId,
          agent: tab.agent,
          threadAlias: tab.alias,
          sessionId: tab.sessionId,
          turnId: null,
          expectExecutions: 1,
          expectOutcome: "completed",
        };
        journalPlan.push(planEntry);

        const startedAtMs = Date.now();
        let fullText = "";
        let turnId = null;

        if (tab.agent === "codex") {
          await tabRequest(tab.tabId, "codex/prompt", {
            text: promptText,
            expectedSessionId: tab.sessionId,
            reviewer: "user",
          });
          const done = await waitEvent(
            eventCursor,
            (p) => p.type === "codex" && p.connection === tab.conn && p.message?.method === "turn/completed",
            30_000
          );
          turnId = done.event.payload.message?.params?.turn?.id || null;
          fullText = done.all
            .filter(
              (e) =>
                e.payload.type === "codex" &&
                e.payload.connection === tab.conn &&
                e.payload.message?.method === "item/agentMessage/delta"
            )
            .map((e) => e.payload.message.params?.delta || "")
            .join("");
        } else {
          const res = await tabRequest(tab.tabId, `${tab.agent}/prompt`, {
            text: promptText,
            expectedSessionId: tab.sessionId,
          });
          turnId = res?.turnId || null;
          fullText = Array.isArray(res?.vslightReply) ? res.vslightReply.join("") : "";
        }
        const endedAtMs = Date.now();
        exp.turnId = turnId;
        planEntry.turnId = turnId;
        const acks = extractEnduranceAcks(fullText);
        for (const ack of acks) {
          observed.push({
            messageId: ack.id,
            attemptId: ack.attemptId,
            sessionId: ack.sessionId || tab.sessionId,
            turnId: ack.turnId || turnId,
            threadAlias: tab.alias,
            agent: tab.agent,
            status: "completed",
            executed: true,
          });
        }
        return { tab, startedAtMs, endedAtMs, ackCount: acks.length };
      };

      const tenResults = await Promise.all(openedTabs.map(runTabTurn));
      await takeTreeSample();
      const latestStart = Math.max(...tenResults.map((r) => r.startedAtMs));
      const earliestEnd = Math.min(...tenResults.map((r) => r.endedAtMs));
      const overlapMs = earliestEnd - latestStart;
      const allTenAcked = tenResults.every((r) => r.ackCount === 1);

      // Libération d'une place puis vérification qu'un nouvel onglet est accepté
      await invokeRoute("agent/tab/close", {}, { id: openedTabs[0].tabId });
      await sleep(300);
      const reopenedTabId = await invokeRoute("agent/tab/open", {}, { agent: "codex" });
      await invokeRoute("agent/tab/close", {}, { id: reopenedTabId });
      for (const tab of openedTabs.slice(1)) {
        await invokeRoute("agent/tab/close", {}, { id: tab.tabId });
      }

      scenarioChecks.push({
        id: "real-svlight-ten-concurrent-tabs-and-11th-refused",
        passed: eleventhRefused && allTenAcked && overlapMs > 0 && Number.isInteger(reopenedTabId),
        detail: `10 fils simultanés (5 CLI × 2) achevés=${allTenAcked}, chevauchement réel=${overlapMs}ms, 11e refusé=${eleventhRefused} (« ${eleventhError.slice(0, 80)} »), réouverture après fermeture OK.`,
      });
    }

    // Arrêt propre de l'instance temporaire (d'abord via window/close pour tester la fermeture réelle de SVLight)
    if (sampleTimer) {
      clearInterval(sampleTimer);
      sampleTimer = null;
    }
    await takeTreeSample();
    try {
      await invokeRoute("window/close", {}, {});
    } catch {
      // La fermeture de la WebView peut couper la réponse IPC : comportement normal.
    }
    cdp.close();
    cdp = null;
    // Laisse SVLight exécuter son propre nettoyage (WindowEvent::Destroyed / RunEvent::Exit / ProcessJob)
    const exitDeadline = Date.now() + 6000;
    while (Date.now() < exitDeadline && findOrphanProcesses([rootPid]).length > 0) {
      await sleep(200);
    }
    if (findOrphanProcesses([rootPid]).length > 0) {
      await stopTrackedSvlightRoot(rootPid, rootStartIso);
      await sleep(1000);
    }
    await sleep(1000);

    const aliveOrphans = findOrphanProcesses([...observedTreePids]);
    const guardAfter = await snapshotSvlightProcesses();
    const guardIncidents = [];
    for (const prev of guardBefore) {
      const stillThere = guardAfter.find((g) => g.pid === prev.pid && g.startTime === prev.startTime);
      if (!stillThere) {
        guardIncidents.push(`PID préexistant ${prev.pid} (${prev.name}) absent après essai.`);
      }
    }

    scenarioChecks.push({
      id: "real-svlight-guard-and-orphans",
      passed: aliveOrphans.length === 0 && guardIncidents.length === 0,
      detail: `Orphelins dans l'arbre temporaire=${aliveOrphans.length}, incidents sur instances préexistantes=${guardIncidents.length}.`,
    });

    const clientIntegrity = reconcileIntegrity({
      expected,
      observed,
      trackedPids: [...observedTreePids],
      orphanPids: aliveOrphans,
    });
    const journalIntegrity = reconcilePlanWithJournal({
      plan: journalPlan,
      journal: readAuditJournal(sandbox.simAuditFile),
      trackedPids: [...observedTreePids],
    });
    const passed =
      clientIntegrity.passed &&
      journalIntegrity.passed &&
      scenarioChecks.every((c) => c.passed);

    return collector.finalize({
      integrity: {
        ...clientIntegrity,
        passed,
        journalVerification: journalIntegrity,
        scenarioChecks,
        coverageScope: {
          targetBinary: "svlight.exe (copie temporaire)",
          targetSha256: binary.sha256,
          pilotingMode: "webview2-devtools-ipc",
          ipcRoutesTested: [...ipcRoutesTested].sort(),
          uiInteractionsTested: [],
          applicationExercisedScenarios: scenarioChecks.map((c) => c.id),
          simulatedOnlyOrPendingUiScenarios: [
            "file-write-confinement (couvert dans runner.mjs harnais protocole)",
            "decision-revisions-LUC-et-relecteur-UI (nécessite interactions interface / groupes liés)",
            "mise-en-veille-OS-reelle (réservé aux campagnes longues manuelles)",
          ],
        },
        guardIncidents,
      },
      notes: [
        "Essai court de bout en bout exécuté sur le véritable binaire svlight.exe (copie temporaire isolée).",
        "Routes applicatives IPC exercées via desktop_request ; aucune interaction graphique DOM/clavier/souris exercée.",
        `Arbre temporaire suivi : ${observedTreePids.size} PID(s), orphelins résiduels : ${aliveOrphans.length}.`,
      ],
    });
  } finally {
    if (sampleTimer) clearInterval(sampleTimer);
    if (cdp) cdp.close();
    if (rootPid) {
      await stopTrackedSvlightRoot(rootPid, rootStartIso).catch(() => {});
    }
    await sleep(300);
    sandbox.cleanup();
  }
}

function parseArgs(argv) {
  const opts = {
    seed: 13122026,
    outputDir: null,
    binaryPath: DEFAULT_BINARY,
    keepSandbox: false,
    allowConcurrentBench: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--seed" && argv[i + 1]) opts.seed = Number(argv[++i]) || argv[i];
    else if (a === "--output-dir" && argv[i + 1]) opts.outputDir = argv[++i];
    else if (a === "--binary" && argv[i + 1]) opts.binaryPath = argv[++i];
    else if (a === "--keep-sandbox") opts.keepSandbox = true;
    else if (a === "--allow-concurrent-bench") opts.allowConcurrentBench = true;
    else if (a === "--json") opts.json = true;
    else throw new Error(`Argument inconnu : ${a}`);
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(`Pilote d'endurance sur le véritable binaire SVLight (WebView2 DevTools IPC)

Usage :
  node tools/endurance/svlight-real-driver.mjs [--output-dir <dir>] [--seed <n>] [--json] [--allow-concurrent-bench]
`);
      process.exit(0);
    }
    const result = await runRealSvlightSmoke(opts);
    if (result.blockedByBench) {
      console.error(`Bloqué : ${result.reason}`);
      for (const b of result.activeBench) {
        console.error(`  PID ${b.pid} (${b.name}) : ${b.commandLine}`);
      }
      process.exit(2);
    }
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const ok = result.integrity?.passed === true;
      const j = result.integrity?.journalVerification;
      console.log(`Essai réel SVLight (${result.durationSec}s) · sha256=${result.config?.targetSha256?.slice(0, 12)}`);
      console.log(
        `Intégrité 4 IDs : ${ok ? "OK" : "ÉCHEC"} · attendus=${result.integrity.expectedCount} · ` +
          `manquants=${result.integrity.missingIds.length} · doublons=${result.integrity.duplicateDeliveries.length} · ` +
          `session_mismatch=${result.integrity.sessionMismatches.length} · turn_mismatch=${result.integrity.turnMismatches.length} · ` +
          `orphelins=${result.integrity.orphanProcesses.length}`
      );
      if (j) {
        console.log(
          `Journal agents  : ${j.passed ? "OK" : "ÉCHEC"} · exécutions=${j.acceptancesObserved}/${j.expectedExecutions} · ` +
            `pertes=${j.lost.length} · doublons=${j.duplicates.length} · mal_routés=${j.misrouted.length} · turn_mismatch=${j.turnMismatches.length}`
        );
      }
      console.log(
        `Mémoire arbre   : échantillons=${result.resources.validSampleCount}/${result.resources.sampleCount} · ` +
          `erreurs=${result.resources.samplingErrors} · ` +
          `privée_résidente_médiane=${result.resources.physicalRam.privateWorkingSetBytes.median ?? "indisponible"} · ` +
          `privée_engagée_médiane=${result.resources.physicalRam.privateCommitBytes.median ?? "indisponible"}`
      );
      for (const c of result.integrity.scenarioChecks || []) {
        console.log(`  [${c.passed ? "OK" : "KO"}] ${c.id} : ${c.detail}`);
      }
      if (!ok) process.exit(1);
    }
  } catch (err) {
    console.error(`Erreur : ${err.message}`);
    process.exit(1);
  }
}
