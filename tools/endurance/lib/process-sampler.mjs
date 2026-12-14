import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const RESOURCE_CATEGORIES = ["editor", "webview", "extensions", "terminal", "cli", "other"];

export function defaultClassifyProcess(proc, explicitMap = new Map()) {
  if (explicitMap && explicitMap.has(proc.pid)) {
    return explicitMap.get(proc.pid);
  }
  const name = String(proc.name || "").toLowerCase();
  if (/svlight|code(\.exe)?$/.test(name)) return "editor";
  if (/msedgewebview2|webview|webkit|gpu-process|renderer/.test(name)) return "webview";
  if (/extensionhost|eslint|tsserver|rust-analyzer|pyright/.test(name)) return "extensions";
  if (/powershell|pwsh|cmd|conhost|bash|zsh|sh|wt/.test(name)) return "terminal";
  if (/node|codex|claude|vibe|opencode|zcode/.test(name)) return "cli";
  return "other";
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function findOrphanProcesses(pids) {
  const unique = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  return unique.filter((pid) => isProcessAlive(pid));
}

export async function queryProcessTree(rootPids, options = {}) {
  const roots = [...new Set((rootPids || []).filter((p) => Number.isInteger(p) && p > 0))];
  if (roots.length === 0) {
    return { processes: [], treePids: [], gpuDedicatedBytes: null, samplingError: null };
  }
  if (process.platform !== "win32") {
    const raw = await queryUnixProcesses(roots, options);
    return { ...raw, treePids: raw.processes.map((p) => p.pid) };
  }

  const rootList = roots.join(",");
  const includeGpu = options.includeGpu === true;
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$roots = @(${rootList})`,
    "$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name)",
    "$children = @{}",
    "foreach ($row in $all) {",
    "  $ppid = [int]$row.ParentProcessId",
    "  if (-not $children.ContainsKey($ppid)) { $children[$ppid] = [System.Collections.Generic.List[int]]::new() }",
    "  $children[$ppid].Add([int]$row.ProcessId)",
    "}",
    "$seen = @{}",
    "$stack = [System.Collections.Generic.Stack[int]]::new()",
    "foreach ($r in $roots) { $stack.Push([int]$r) }",
    "while ($stack.Count -gt 0) {",
    "  $cur = $stack.Pop()",
    "  if ($seen.ContainsKey($cur)) { continue }",
    "  $seen[$cur] = $true",
    "  if ($children.ContainsKey($cur)) { foreach ($c in $children[$cur]) { $stack.Push($c) } }",
    "}",
    "$treeIds = @($seen.Keys)",
    "$procs = @()",
    "foreach ($id in $treeIds) { $p = Get-Process -Id $id; if ($p) { $procs += $p } }",
    "$perfMap = @{}",
    "if ($procs.Count -gt 0) {",
    "  try {",
    "    $liveIds = @($procs | ForEach-Object { [int]$_.Id })",
    "    $filter = 'IDProcess IN (' + ($liveIds -join ',') + ')'",
    "    $rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter $filter",
    "    if (-not $rows) { $rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process }",
    "    foreach ($row in @($rows)) { if ($row.IDProcess -gt 0) { $perfMap[[int]$row.IDProcess] = $row } }",
    "  } catch {}",
    "}",
    "$items = foreach ($p in $procs) {",
    "  $perf = $perfMap[[int]$p.Id]",
    "  $privWs = if ($perf -and $null -ne $perf.WorkingSetPrivate) { [int64]$perf.WorkingSetPrivate } else { $null }",
    "  $wsSource = if ($null -ne $privWs) { 'perf' } else { 'indisponible' }",
    "  $privCommit = if ($perf -and $null -ne $perf.PrivateBytes) { [int64]$perf.PrivateBytes } else { [int64]$p.PrivateMemorySize64 }",
    "  [pscustomobject]@{",
    "    pid = [int]$p.Id",
    "    name = [string]$p.ProcessName",
    "    privateWorkingSetBytes = $privWs",
    "    wsSource = $wsSource",
    "    privateCommitBytes = $privCommit",
    "    workingSetBytes = [int64]$p.WorkingSet64",
    "    cpuTimeMs = [double]($p.TotalProcessorTime.TotalMilliseconds)",
    "    handles = [int]$p.HandleCount",
    "    threads = [int]$p.Threads.Count",
    "  }",
    "}",
    includeGpu
      ? "$gpu = $null; try { $g = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory; if ($g) { $gpu = [int64](($g | Measure-Object -Property DedicatedUsage -Sum).Sum) } } catch {}"
      : "$gpu = $null",
    "[pscustomobject]@{ treePids = @($procs | ForEach-Object { [int]$_.Id }); processes = @($items); gpuDedicatedBytes = $gpu } | ConvertTo-Json -Depth 4 -Compress",
  ].join("\n");

  const shell = options.shell || "powershell.exe";
  try {
    const { stdout } = await execFileAsync(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: options.timeoutMs || 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return { processes: [], treePids: [], gpuDedicatedBytes: null, samplingError: null };
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes
        ? [parsed.processes]
        : [];
    const treePids = Array.isArray(parsed.treePids)
      ? parsed.treePids.map(Number)
      : parsed.treePids
        ? [Number(parsed.treePids)]
        : [];
    return {
      treePids,
      processes: list.map((p) => ({
        pid: Number(p.pid),
        name: String(p.name || ""),
        privateWorkingSetBytes:
          p.privateWorkingSetBytes === null || p.privateWorkingSetBytes === undefined
            ? null
            : Math.max(0, Number(p.privateWorkingSetBytes)),
        wsSource: p.wsSource || (p.privateWorkingSetBytes == null ? "indisponible" : "perf"),
        privateCommitBytes: Math.max(0, Number(p.privateCommitBytes) || 0),
        workingSetBytes: Math.max(0, Number(p.workingSetBytes) || 0),
        cpuTimeMs: Math.max(0, Number(p.cpuTimeMs) || 0),
        handles: Math.max(0, Number(p.handles) || 0),
        threads: Math.max(0, Number(p.threads) || 0),
      })),
      gpuDedicatedBytes:
        parsed.gpuDedicatedBytes === null || parsed.gpuDedicatedBytes === undefined
          ? null
          : Math.max(0, Number(parsed.gpuDedicatedBytes) || 0),
      samplingError: null,
    };
  } catch (err) {
    return {
      processes: [],
      treePids: [],
      gpuDedicatedBytes: null,
      samplingError: `Échec échantillonnage arbre Windows (${shell}) : ${err?.message || String(err)}`,
    };
  }
}

export async function queryOsProcesses(pids = null, options = {}) {
  const targetPids = Array.isArray(pids)
    ? [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))]
    : null;
  if (targetPids && targetPids.length === 0) {
    return { processes: [], gpuDedicatedBytes: null, samplingError: null };
  }

  if (process.platform === "win32") {
    return queryWindowsProcesses(targetPids, options);
  }
  return queryUnixProcesses(targetPids, options);
}

async function queryWindowsProcesses(targetPids, options = {}) {
  const pidList = targetPids ? targetPids.join(",") : "";
  const includeGpu = options.includeGpu === true;
  // WorkingSetPrivate comes strictly from Win32_PerfFormattedData_PerfProc_Process.
  // WorkingSet64 (which includes shared memory) NEVER replaces WorkingSetPrivate.
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    targetPids
      ? `$target = @(${pidList}); $procs = @(Get-Process -Id $target)`
      : "$procs = @(Get-Process)",
    "$perfMap = @{}",
    "if ($procs.Count -gt 0) {",
    "  try {",
    "    $liveIds = @($procs | ForEach-Object { [int]$_.Id })",
    "    $filter = 'IDProcess IN (' + ($liveIds -join ',') + ')'",
    "    $rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter $filter",
    "    if (-not $rows) { $rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process }",
    "    foreach ($row in @($rows)) {",
    "      if ($row.IDProcess -gt 0) { $perfMap[[int]$row.IDProcess] = $row }",
    "    }",
    "  } catch {}",
    "}",
    "$items = foreach ($p in $procs) {",
    "  $perf = $perfMap[[int]$p.Id]",
    "  $privWs = if ($perf -and $null -ne $perf.WorkingSetPrivate) { [int64]$perf.WorkingSetPrivate } else { $null }",
    "  $wsSource = if ($null -ne $privWs) { 'perf' } else { 'indisponible' }",
    "  $privCommit = if ($perf -and $null -ne $perf.PrivateBytes) { [int64]$perf.PrivateBytes } else { [int64]$p.PrivateMemorySize64 }",
    "  [pscustomobject]@{",
    "    pid = [int]$p.Id",
    "    name = [string]$p.ProcessName",
    "    privateWorkingSetBytes = $privWs",
    "    wsSource = $wsSource",
    "    privateCommitBytes = $privCommit",
    "    workingSetBytes = [int64]$p.WorkingSet64",
    "    cpuTimeMs = [double]($p.TotalProcessorTime.TotalMilliseconds)",
    "    handles = [int]$p.HandleCount",
    "    threads = [int]$p.Threads.Count",
    "  }",
    "}",
    includeGpu
      ? "$gpu = $null; try { $g = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory; if ($g) { $gpu = [int64](($g | Measure-Object -Property DedicatedUsage -Sum).Sum) } } catch {}"
      : "$gpu = $null",
    "[pscustomobject]@{ processes = @($items); gpuDedicatedBytes = $gpu } | ConvertTo-Json -Depth 4 -Compress",
  ].join("\n");

  const shell = options.shell || "powershell.exe";
  try {
    const { stdout } = await execFileAsync(
      shell,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: options.timeoutMs || 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return { processes: [], gpuDedicatedBytes: null, samplingError: null };
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed.processes)
      ? parsed.processes
      : parsed.processes
        ? [parsed.processes]
        : [];
    return {
      processes: list.map((p) => ({
        pid: Number(p.pid),
        name: String(p.name || ""),
        privateWorkingSetBytes:
          p.privateWorkingSetBytes === null || p.privateWorkingSetBytes === undefined
            ? null
            : Math.max(0, Number(p.privateWorkingSetBytes)),
        wsSource: p.wsSource || (p.privateWorkingSetBytes == null ? "indisponible" : "perf"),
        privateCommitBytes: Math.max(0, Number(p.privateCommitBytes) || 0),
        workingSetBytes: Math.max(0, Number(p.workingSetBytes) || 0),
        cpuTimeMs: Math.max(0, Number(p.cpuTimeMs) || 0),
        handles: Math.max(0, Number(p.handles) || 0),
        threads: Math.max(0, Number(p.threads) || 0),
      })),
      gpuDedicatedBytes:
        parsed.gpuDedicatedBytes === null || parsed.gpuDedicatedBytes === undefined
          ? null
          : Math.max(0, Number(parsed.gpuDedicatedBytes) || 0),
      samplingError: null,
    };
  } catch (err) {
    // Never fabricate or substitute pilot memory on sampler failure.
    return {
      processes: [],
      gpuDedicatedBytes: null,
      samplingError: `Échec échantillonnage Windows (${shell}) : ${err?.message || String(err)}`,
    };
  }
}

async function queryUnixProcesses(targetPids, options = {}) {
  try {
    const args = targetPids
      ? ["-o", "pid=,comm=,rss=,vsz=,time=", "-p", targetPids.join(",")]
      : ["-e", "-o", "pid=,comm=,rss=,vsz=,time="];
    const { stdout } = await execFileAsync("ps", args, {
      timeout: options.timeoutMs || 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const processes = [];
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5) continue;
      const pid = Number(parts[0]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const rssBytes = (Number(parts[2]) || 0) * 1024;
      const vszBytes = (Number(parts[3]) || 0) * 1024;
      processes.push({
        pid,
        name: parts[1],
        privateWorkingSetBytes: null,
        wsSource: "indisponible",
        privateCommitBytes: vszBytes,
        workingSetBytes: rssBytes,
        cpuTimeMs: parsePsTime(parts[4]),
        handles: 0,
        threads: 0,
      });
    }
    return { processes, gpuDedicatedBytes: null, samplingError: null };
  } catch (err) {
    return {
      processes: [],
      gpuDedicatedBytes: null,
      samplingError: `Échec échantillonnage Unix (ps) : ${err?.message || String(err)}`,
    };
  }
}

function parsePsTime(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text || ""));
  if (!match) return 0;
  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);
  return (days * 86400 + hours * 3600 + minutes * 60 + seconds) * 1000;
}

/**
 * Aggregates raw OS process readings into a svlight.metrics.v1 ResourceSample.
 * Guarantees:
 * - Each PID is counted at most once (deduplicating shared processes).
 * - Categories are separated: editor, webview, extensions, terminal, cli, other.
 * - WorkingSetPrivate is never substituted with total WorkingSet64; unavailable values stay null.
 * - GPU memory is kept strictly separate from physical RAM totals.
 * - Sampler failures are surfaced explicitly via samplingStatus="error" and samplingError.
 */
export function aggregateResourceSample(raw, options = {}) {
  const ts = options.ts || new Date().toISOString();
  const elapsedSec = Number(options.elapsedSec) || 0;
  const explicitCategories = options.categoryByPid || new Map();
  const classify = options.classify || defaultClassifyProcess;
  const previousCpu = options.previousCpu || new Map();
  const intervalMs = Math.max(1, Number(options.intervalMs) || 1000);

  const byCategory = {};
  for (const cat of RESOURCE_CATEGORIES) {
    byCategory[cat] = {
      processCount: 0,
      pids: [],
      privateWorkingSetBytes: null,
      privateWorkingSetComplete: true,
      privateCommitBytes: 0,
      cpuPercent: 0,
      handles: 0,
      threads: 0,
    };
  }

  if (raw?.samplingError) {
    return {
      ts,
      elapsedSec: Number(elapsedSec.toFixed(3)),
      samplingStatus: "error",
      samplingError: String(raw.samplingError),
      physicalRam: {
        privateWorkingSetBytes: null,
        privateWorkingSetComplete: false,
        privateCommitBytes: null,
      },
      cpuPercent: null,
      processCount: 0,
      handles: 0,
      threads: 0,
      deduplicatedSharedPids: 0,
      byCategory,
      gpu: {
        dedicatedBytes: null,
        includedInPhysicalRam: false,
      },
    };
  }

  const seenPids = new Set();
  let totalPrivateWorkingSetBytes = 0;
  let totalWsMeasuredCount = 0;
  let totalWsMissingCount = 0;
  let totalPrivateCommitBytes = 0;
  let totalCpuPercent = 0;
  let totalHandles = 0;
  let totalThreads = 0;
  let deduplicatedSharedPids = 0;

  for (const proc of raw.processes || []) {
    if (!Number.isInteger(proc.pid) || proc.pid <= 0) continue;
    if (seenPids.has(proc.pid)) {
      deduplicatedSharedPids++;
      continue;
    }
    seenPids.add(proc.pid);

    const cat = RESOURCE_CATEGORIES.includes(proc.category)
      ? proc.category
      : classify(proc, explicitCategories);
    const bucket = byCategory[RESOURCE_CATEGORIES.includes(cat) ? cat : "other"];

    const prev = previousCpu.get(proc.pid);
    let cpuPct = 0;
    if (prev !== undefined && proc.cpuTimeMs >= prev) {
      cpuPct = ((proc.cpuTimeMs - prev) / intervalMs) * 100;
    }
    previousCpu.set(proc.pid, proc.cpuTimeMs || 0);

    const hasPrivWs =
      proc.privateWorkingSetBytes !== null &&
      proc.privateWorkingSetBytes !== undefined &&
      Number.isFinite(Number(proc.privateWorkingSetBytes));
    const pws = hasPrivWs ? Math.max(0, Number(proc.privateWorkingSetBytes)) : null;
    const pcom = Math.max(0, Number(proc.privateCommitBytes) || 0);
    const handles = Math.max(0, Number(proc.handles) || 0);
    const threads = Math.max(0, Number(proc.threads) || 0);

    bucket.processCount++;
    bucket.pids.push(proc.pid);
    if (pws !== null) {
      bucket.privateWorkingSetBytes = (bucket.privateWorkingSetBytes ?? 0) + pws;
      totalPrivateWorkingSetBytes += pws;
      totalWsMeasuredCount++;
    } else {
      bucket.privateWorkingSetComplete = false;
      totalWsMissingCount++;
    }
    bucket.privateCommitBytes += pcom;
    bucket.cpuPercent = Number((bucket.cpuPercent + cpuPct).toFixed(2));
    bucket.handles += handles;
    bucket.threads += threads;

    totalPrivateCommitBytes += pcom;
    totalCpuPercent += cpuPct;
    totalHandles += handles;
    totalThreads += threads;
  }

  return {
    ts,
    elapsedSec: Number(elapsedSec.toFixed(3)),
    samplingStatus: "ok",
    samplingError: null,
    physicalRam: {
      privateWorkingSetBytes: totalWsMeasuredCount > 0 ? totalPrivateWorkingSetBytes : null,
      privateWorkingSetComplete: totalWsMissingCount === 0,
      privateCommitBytes: totalPrivateCommitBytes,
    },
    cpuPercent: Number(totalCpuPercent.toFixed(2)),
    processCount: seenPids.size,
    handles: totalHandles,
    threads: totalThreads,
    deduplicatedSharedPids,
    byCategory,
    // Strictly separated from physicalRam (Chantier 4.2 rule: never add GPU memory to physical RAM).
    gpu: {
      dedicatedBytes: raw.gpuDedicatedBytes ?? null,
      includedInPhysicalRam: false,
    },
  };
}

/**
 * Interop adapter for Lot PERFORMANCES (`tools/bench/lib.ps1` `Get-BenchSample` rows).
 * Converts bench process rows (`Pid`, `Name`, `PrivateBytes`, `WsPrivate`, `WsSource`, `CpuPctCore`, `Handles`, `Threads`)
 * directly into a `svlight.metrics.v1` ResourceSample without double-counting shared PIDs.
 */
export function fromBenchSampleRows(rows, options = {}) {
  const processes = (rows || []).map((row) => ({
    pid: Number(row.Pid ?? row.pid),
    name: String(row.Name ?? row.name ?? ""),
    privateWorkingSetBytes:
      row.WsPrivate === null || row.WsPrivate === undefined || row.WsPrivate === ""
        ? null
        : Number(row.WsPrivate),
    wsSource: row.WsSource ?? (row.WsPrivate == null ? "indisponible" : "perf"),
    privateCommitBytes: Number(row.PrivateBytes ?? row.privateCommitBytes ?? 0),
    cpuTimeMs: 0,
    handles: Number(row.Handles ?? row.handles ?? 0),
    threads: Number(row.Threads ?? row.threads ?? 0),
  }));
  const sample = aggregateResourceSample({ processes, gpuDedicatedBytes: options.gpuDedicatedBytes ?? null }, options);
  // Preserve precomputed CpuPctCore from Get-BenchSample when present
  const seen = new Set();
  let totalCpu = 0;
  for (const row of rows || []) {
    const pid = Number(row.Pid ?? row.pid);
    if (!Number.isInteger(pid) || seen.has(pid)) continue;
    seen.add(pid);
    const pct = Number(row.CpuPctCore ?? 0);
    if (Number.isFinite(pct)) totalCpu += pct;
  }
  if (totalCpu > 0) sample.cpuPercent = Number(totalCpu.toFixed(2));
  return sample;
}
