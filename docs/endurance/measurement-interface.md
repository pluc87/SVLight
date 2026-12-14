# Interface de mesure commune · `svlight.metrics.v1`

Ce contrat définit le format de données et l’API JavaScript exposés par `tools/endurance/lib/` pour les lots **ENDURANCE** (chantier 5) et **PERFORMANCES** (chantier 4, `tools/bench/`).

Modules concernés :
- `tools/endurance/lib/metrics-interface.mjs`
- `tools/endurance/lib/process-sampler.mjs`
- `tools/endurance/lib/telemetry-log.mjs`
- `tools/endurance/lib/verify.mjs`

## 1. Principes communs (banc commun, chantiers 4 et 5)

1. **Quatre identifiants distincts** : chaque remise et réconciliation distingue `messageId`, `attemptId`, `sessionId` et `turnId` (vérifiés à la fois côté client dans `reconcileIntegrity` et côté journal indépendant des simulateurs dans `reconcilePlanWithJournal`).
2. **Journal technique non sensible** : les prompts, réponses, pièces jointes, chemins privés, adresses e-mail et jetons sont exclus et filtrés avant écriture (`sanitizeTelemetryValue`). Le journal NDJSON est borné en taille (`maxBytes`) et soumis à rotation (`maxFiles`).
3. **Échantillonnage 1 Hz sans double comptage** : chaque PID est compté **au plus une fois** (`deduplicatedSharedPids`). Les processus sont classés en 6 catégories : `editor`, `webview`, `extensions`, `terminal`, `cli`, `other`.
4. **Intégrité de `WorkingSetPrivate`** : la mémoire privée résidente provient uniquement de `Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate`. Si le compteur est indisponible, sa valeur reste `null` (`wsSource: "indisponible"`, `privateWorkingSetComplete: false`). **`WorkingSet64` (mémoire partagée incluse) ne la remplace jamais.**
5. **Séparation stricte du GPU** : `gpu.dedicatedBytes` est enregistré séparément avec `gpu.includedInPhysicalRam: false` et n’est jamais additionné à `physicalRam`.
6. **Aucune mesure fabriquée sur erreur** : un échec de l’échantillonneur OS renvoie explicitement `samplingStatus: "error"` et `samplingError`, avec des métriques à `null` (aucun repli silencieux vers la mémoire du pilote).

## 2. Schéma JSON (`svlight.metrics.v1`)

### 2.1 Rapport consolidé (`report.json`)

```json
{
  "schemaVersion": "svlight.metrics.v1",
  "runId": "run-1797184000000-1234",
  "suite": "endurance | performance",
  "scenario": "smoke | 20m | 2h | 8h-steady | 8h-chaos | 24h | A..F",
  "campaignProfile": "smoke",
  "commit": "594439a",
  "appVersion": "0.4.0",
  "nodeVersion": "v24.10.0",
  "os": { "platform": "win32", "release": "10.0.26300", "arch": "x64" },
  "seed": 13122026,
  "startedAt": "2026-12-13T18:00:00.000Z",
  "endedAt": "2026-12-13T18:00:20.000Z",
  "durationSec": 20.0,
  "config": {},
  "telemetry": {
    "totalEvents": 120,
    "totalBytesWritten": 24576,
    "rotations": 0,
    "maxBytes": 2097152,
    "maxFiles": 5,
    "fileCount": 1,
    "transitionCounts": { "queued->submitting": 35, "accepted->completed": 28 },
    "errorCounts": {},
    "agentBytes": { "codex": 4096 }
  },
  "interactions": {
    "startup": { "count": 1, "min": 210, "max": 210, "span": 0, "median": 210, "mean": 210, "p95": 210, "p99": 210 },
    "keystroke": { "count": 0, "min": null, "max": null, "span": null, "median": null, "mean": null, "p95": null, "p99": null },
    "thread_switch": { "count": 0 },
    "editor_return": { "count": 0 },
    "first_chunk": { "count": 30 },
    "turn_complete": { "count": 30 },
    "crash_detection": { "count": 1 }
  },
  "resources": {
    "sampleCount": 20,
    "validSampleCount": 20,
    "samplingErrors": 0,
    "physicalRam": {
      "privateWorkingSetBytes": { "count": 20, "min": 0, "max": 0, "span": 0, "median": 0, "mean": 0, "p95": 0, "p99": 0 },
      "privateCommitBytes": { "count": 20 },
      "stabilizedAt30sBytes": null,
      "stabilizedAt120sBytes": null
    },
    "cpuPercent": { "count": 20 },
    "gpu": {
      "dedicatedBytes": { "count": 0 },
      "includedInPhysicalRam": false
    },
    "byCategory": {
      "editor": { "privateWorkingSetBytes": {}, "privateCommitBytes": {}, "maxProcessCount": 1 },
      "webview": {},
      "extensions": {},
      "terminal": {},
      "cli": {},
      "other": {}
    },
    "drift": {
      "evaluated": false,
      "windowA": { "startSec": 3600, "endSec": 4500 },
      "windowB": { "startSec": 25200, "endSec": 26100 },
      "thresholdPct": 10,
      "alert": false
    }
  },
  "integrity": {
    "passed": true,
    "expectedCount": 35,
    "observedCount": 35,
    "distinctAttemptsObserved": 35,
    "distinctTurnsObserved": 31,
    "missingIds": [],
    "duplicateDeliveries": [],
    "duplicateAttempts": [],
    "attemptMismatches": [],
    "turnMismatches": [],
    "unexpectedIds": [],
    "wrongThreadAttributions": [],
    "unexplainedIds": [],
    "orphanProcesses": [],
    "journalVerification": { "passed": true }
  },
  "notes": []
}
```

### 2.2 Événement de transition (`telemetry.ndjson`)

```json
{
  "ts": "2026-12-13T18:00:01.200Z",
  "kind": "transition",
  "elapsedMs": 1200,
  "messageId": "conc-m0006",
  "attemptId": "att-6-1",
  "turnId": "codex-turn-1-4266",
  "threadAlias": "FIL-1",
  "agent": "codex",
  "fromPhase": "accepted",
  "toPhase": "completed",
  "bytes": 248,
  "errorCode": null,
  "durationMs": 182
}
```

### 2.3 Échantillon ressources 1 Hz (`resource-samples.ndjson`)

```json
{
  "ts": "2026-12-13T18:00:05.000Z",
  "elapsedSec": 5.0,
  "samplingStatus": "ok",
  "samplingError": null,
  "physicalRam": {
    "privateWorkingSetBytes": 215000000,
    "privateWorkingSetComplete": true,
    "privateCommitBytes": 240000000
  },
  "cpuPercent": 4.2,
  "processCount": 4,
  "handles": 1420,
  "threads": 84,
  "deduplicatedSharedPids": 0,
  "byCategory": { "editor": {}, "webview": {}, "extensions": {}, "terminal": {}, "cli": {}, "other": {} },
  "gpu": { "dedicatedBytes": null, "includedInPhysicalRam": false }
}
```

## 3. Réutilisation par le lot PERFORMANCES (`tools/bench/`)

### 3.1 Collecte directe en JavaScript

```js
import {
  createMetricsCollector,
  fromBenchSampleRows,
  computeStats,
  computeMemoryDrift,
} from "../endurance/lib/metrics-interface.mjs";

const collector = createMetricsCollector({
  suite: "performance",
  scenario: "C-10-conversations",
  outputDir: "docs/bench/resultats/raw/passage-1",
  seed: 1,
});

// Enregistrer une interaction mesurée (startup, keystroke, thread_switch, editor_return)
collector.recordInteraction({ kind: "startup", durationMs: 215 });

// Importer un relevé issu de tools/bench/lib.ps1 (Get-BenchSample)
const sample = fromBenchSampleRows(rowsFromPowerShell, { elapsedSec: 30 });
collector.recordResourceSample(sample);

const report = collector.finalize();
```

### 3.2 Correspondance directe avec `tools/bench/lib.ps1`

| Colonne `Get-BenchSample` (`tools/bench/lib.ps1`) | Champ `svlight.metrics.v1` |
| --- | --- |
| `Pid` | Dédupliqué dans `byCategory[cat].pids` |
| `Name` | Classifié en `editor`, `webview`, `extensions`, `terminal`, `cli`, `other` |
| `PrivateBytes` | `physicalRam.privateCommitBytes` |
| `WsPrivate` (`WsSource = "perf"` uniquement) | `physicalRam.privateWorkingSetBytes` (`null` si `indisponible`) |
| `CpuPctCore` | `cpuPercent` |
| `Handles`, `Threads` | `handles`, `threads` |

### 3.3 Seuils et calculs intégrés

- **Statistiques entre passages et interactions** (`computeStats`) : `min`, `max`, `span` (étendue), `median`, `mean`, `p95`, `p99`.
- **Stabilisation mémoire** (`computeStabilizedValue`) : médiane autour de `T+30 s` et `T+120 s` (fenêtre ±5 s).
- **Dérive mémoire 8 h / 24 h** (`computeMemoryDrift`) : compare les médianes de mémoire privée résidente entre `H+1..H+1h15` (`3600..4500 s`) et `H+7..H+7h15` (`25200..26100 s`) et lève `alert: true` au-delà de `+10 %`.
