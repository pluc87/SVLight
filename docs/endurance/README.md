# SVLight · Banc d’endurance déterministe (chantier 5)

Ce dossier documente les simulateurs CLI, le pilote déterministe, le vérificateur indépendant et les campagnes paramétrables créés dans `tools/endurance/` pour le [plan de stabilisation bêta Windows](../plan-beta-windows.md#5-endurance).

## Règles de sécurité et périmètre

- **Dépôts et profils temporaires uniquement** : chaque exécution crée un bac à sable isolé dans le dossier temporaire système (`os.tmpdir()/svlight-endurance-*`) contenant un dépôt Git de planification, un dépôt secondaire et un dépôt synthétique optionnel, ainsi que des dossiers de profil isolés (`VSLIGHT_DATA_DIR`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `VIBE_HOME`, `ZCODE_DATA_BASE_DIR`, `XDG_*`). Le bac à sable est supprimé automatiquement à la fin de l’essai (sauf `--keep-sandbox`).
- **Zéro appel payant et zéro fuite d’identifiants** : les variables d’API réelles (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `MISTRAL_API_KEY`, etc.) sont purgées de l’environnement transmis aux simulateurs. Aucun appel réseau n’est effectué.
- **Sécurité des exécutables** : les lanceurs générés par `lib/sandbox.mjs` vivent dans un dossier `bin/` strictement **extérieur** aux dépôts temporaires, conformément à la règle `checked_executable` de SVLight (`src-tauri/src/main.rs`).
- **Garde-fou campagnes longues** : toute campagne dont la durée effective dépasse 60 secondes (`20m`, `2h`, `8h-steady`, `8h-chaos`, `24h`) est refusée sans l’indicateur explicite `--confirm-long-run`.
- **Aucun fichier de l’application ni de la CI n’est modifié** par ce banc.

## Mutualisation avec `tools/bench/` (FIL-3) et `tools/messaging-recipe/` (FIL-5)

Conformément à la décision d’architecture du coordinateur (FIL-1) :
- **Simulateurs communs de charge régulière** : `tools/bench/sim-codex.mjs` et `tools/bench/sim-traffic.mjs` restent en place sous la responsabilité de FIL-3 (aucun déplacement ni duplication). `tools/endurance/lib/sandbox.mjs` et `svlight-sim-env.mjs` exposent `BENCH_SIMULATORS` et l’option `codexMode: "bench-common"` (`--common-codex`) pour réutiliser directement `tools/bench/sim-codex.mjs` sur les charges régulières compatibles.
- **Convention commune `SIM_SEED` et `SIM_LOG`** : `codex-sim.mjs`, `acp-sim.mjs`, `zcode-sim.mjs`, `sandbox.mjs` et `svlight-sim-env.mjs` acceptent tous `SIM_SEED` et `codex-sim.mjs` écrit les événements JSONL `turn/start` et `turn/completed` dans `SIM_LOG` (en plus de `SVLIGHT_SIM_AUDIT_FILE`) de manière rétrocompatible avec les campagnes FIL-3 déjà réalisées.
- **Scénarios de remise et accusés périmés** : `tools/messaging-recipe/` (FIL-5) fournit les scénarios de référence sur deux fenêtres pour les coupures après acceptation, les accusés périmés et la récupération d’historique Codex, et peut servir de modèle de repli par boîte aux lettres locale si le port DevTools WebView2 n’était pas disponible.

## Architecture (`tools/endurance/`)

| Fichier | Rôle |
| --- | --- |
| `simulators/sim-engine.mjs` | PRNG déterministe (Mulberry32), analyseur de directives `[SIM:{...}]`, stockage persistant verrouillé multi-processus, écriture confinée, journal d’audit non sensible |
| `simulators/codex-sim.mjs` | Simulateur `codex app-server` compatible avec `src-tauri/src/codex.rs` (streaming, `turn/steer`, `turn/interrupt`, autorisations, historique paginé, verrou écrivain, `outputSchema` éditeur) |
| `simulators/acp-sim.mjs` | Simulateur ACP JSON-RPC 2.0 compatible avec `src-tauri/src/acp.rs` pour `claude`, `vibe` (`browser-auth`) et `opencode` (`acp`), sous-agents et actions IA ponctuelles (`editor_action.rs`) |
| `simulators/zcode-sim.mjs` | Simulateur `zcode app-server --stdio` compatible avec `src-tauri/src/zcode_protocol.rs` (`runtime/capabilities`, `session/event`, `interaction/requestPermission`, `project_token_login_required`) |
| `bin/*.cmd`, `bin/*.sh` | Lanceurs prêts à l’emploi pour `VSLIGHT_CODEX`, `VSLIGHT_CLAUDE_ACP`, `VSLIGHT_VIBE_ACP`, `VSLIGHT_OPENCODE`, `VSLIGHT_ZCODE` |
| `lib/sandbox.mjs` | Création et nettoyage des dépôts Git temporaires, profils isolés, shims externes et marqueur de confiance temporaire (`writeTempTrustMarker`) |
| `lib/protocol-clients.mjs` | Clients protocolaires fidèles (Codex, ACP, ZCode), réserve de 10 emplacements par fenêtre (`AgentSlotPool`), suivi des PID |
| `lib/verify.mjs` | Vérificateur indépendant qui rapproche le plan attendu du **journal d’audit écrit par les simulateurs** (pertes, doublons, tentatives inattendues, mauvais routage, inachevés, orphelins, lignes illisibles) |
| `lib/telemetry-log.mjs` | Journal technique NDJSON sans secrets/prompts/chemins privés, avec plafond de taille et rotation |
| `lib/process-sampler.mjs` | Échantillonneur OS (déduplication PID, catégories séparées, `WorkingSetPrivate` sans substitution par `WorkingSet64`, GPU séparé, erreurs explicites, interop `tools/bench/lib.ps1`) |
| `lib/metrics-interface.mjs` | Interface de mesure partagée `svlight.metrics.v1` (médiane, étendue, p95, p99, stabilisation 30 s / 120 s, dérive H+1 vs H+7, réconciliation 3 identifiants) |
| `lib/campaigns.mjs` | Profils de campagnes : `smoke`, `20m`, `2h`, `8h-steady`, `8h-chaos`, `24h` |
| `runner.mjs` | Pilote CLI autonome (harnais protocole) et module exécutable (`runEnduranceCampaign`) |
| `svlight-real-driver.mjs` | Pilote voie 2 sur le **véritable binaire `svlight.exe`** via WebView2 DevTools IPC (`desktop_request` + `vslight-event`), dans une copie temporaire isolée, avec garde-fou anti-collision FIL-3 et échantillonnage d’arbre de processus |
| `svlight-sim-env.mjs` | Générateur d’environnement isolé prêt à brancher sur le vrai binaire `svlight.exe` (réutilisable par le lot PERFORMANCES) |
| `tests/*.test.mjs` | Suite automatisée `node:test` (35 tests couvrant protocoles, cas négatifs 4 identifiants, mesure, arbre de processus et campagne courte) |

## Exécuter les tests courts et les campagnes

### 1. Suite automatisée complète (recommandée)

```powershell
node --test "tools/endurance/tests/*.test.mjs"
```

### 2. Test court fonctionnel (`smoke`, ~15–20 s)

```powershell
node tools/endurance/runner.mjs --campaign smoke
```

Pour exporter les artefacts (`report.json`, `telemetry.ndjson`, `resource-samples.ndjson`) dans un dossier temporaire :

```powershell
node tools/endurance/runner.mjs --campaign smoke --output-dir "$env:TEMP\svlight-endurance-report"
```

### 3. Inspection d’une campagne longue sans exécution (`--dry-run`)

```powershell
node tools/endurance/runner.mjs --campaign 20m --dry-run
node tools/endurance/runner.mjs --campaign 2h --dry-run
node tools/endurance/runner.mjs --campaign 8h-steady --dry-run
node tools/endurance/runner.mjs --campaign 8h-chaos --dry-run
node tools/endurance/runner.mjs --campaign 24h --dry-run
```

### 4. Lancement explicite d’une campagne longue (manuel uniquement)

```powershell
# Palier 20 minutes
node tools/endurance/runner.mjs --campaign 20m --confirm-long-run --output-dir "$env:TEMP\endurance-20m"

# Palier 2 heures (1h Codex 10 fils + 1h série mixte 2 fils par outil)
node tools/endurance/runner.mjs --campaign 2h --confirm-long-run --output-dir "$env:TEMP\endurance-2h"

# Nuit 8 heures sans redémarrage (mesure de dérive H+1..H+1h15 vs H+7..H+7h15)
node tools/endurance/runner.mjs --campaign 8h-steady --confirm-long-run --output-dir "$env:TEMP\endurance-8h-steady"

# Nuit 8 heures programme d'incidents (tableau 5.2)
node tools/endurance/runner.mjs --campaign 8h-chaos --confirm-long-run --output-dir "$env:TEMP\endurance-8h-chaos"

# Campagne candidate 24 heures
node tools/endurance/runner.mjs --campaign 24h --confirm-long-run --output-dir "$env:TEMP\endurance-24h"
```

Il est également possible de tester l’enchaînement accéléré d’un programme long sans attendre des heures :

```powershell
node tools/endurance/runner.mjs --campaign 8h-chaos --time-scale 3600 --duration-sec 5
```

## Brancher les simulateurs et exécuter l’essai court sur le vrai binaire SVLight (voie 2)

### Essai court automatisé sur le vrai binaire (`svlight-real-driver.mjs`)

```powershell
node tools/endurance/svlight-real-driver.mjs --output-dir "$env:TEMP\svlight-real-smoke"
```

Fonctionnement et garde-fous :
- **Anti-collision avec le lot PERFORMANCES (FIL-3)** : avant de lancer `svlight.exe`, le pilote vérifie qu’aucun processus `run-bench.ps1`, `run-passage.ps1`, `drive-svlight.mjs` ou `drive-vscode.mjs` n’est actif. S’il en détecte un, il s’arrête immédiatement avec le code de sortie `2` sans lancer SVLight (sauf `--allow-concurrent-bench`).
- **Isolation totale** : copie temporaire de `src-tauri/target/release/svlight.exe` (vérifiée MZ + SHA-256) dans le bac à sable, profil temporaire `VSLIGHT_DATA_DIR`, dépôt temporaire pré-approuvé (`trusted-workspaces/<sha256>`), port DevTools éphémère libre, variables `VSLIGHT_*` pointant vers les simulateurs hors dépôt, aucune clé API réelle.
- **Protection des fenêtres préexistantes** : les PID `svlight*` présents avant le lancement sont photographiés (`PID + StartTime`) ; seul le PID lancé par le pilote est arrêté en fin d’essai, puis l’absence d’orphelins dans son arbre et l’intégrité des instances préexistantes sont vérifiées.
- **Appels applicatifs vs interactions graphiques** : le pilote privilégie exclusivement les routes IPC `desktop_request` (`info`, `agent/tab/open`, `agent/tab/request`, `agent/tab/close`, `codex/*`, `claude/*`, `vibe/*`, `opencode/*`, `zcode/*`) et l’écoute temps réel `vslight-event`. Le rapport distingue explicitement `applicationExercisedScenarios`, `simulatedOnlyOrPendingUiScenarios`, `ipcRoutesTested` et `uiInteractionsTested: []` (aucun clic/saisie DOM exercé).
- **Scénarios couverts sur le vrai binaire** : streaming Codex + rapprochement 4 identifiants (`messageId`, `attemptId`, `sessionId`, `turnId`), autorisation Codex (`codex/approve` + `[APPROVAL_ACCEPT]`), arrêt propre (`codex/interrupt` + 0 delta résiduel), expiration d’authentification Codex, panne brutale après acceptation (`codex-disconnected` < 10 s, redémarrage, `codex/open`, preuve unique dans `codex/history` sans réexécution automatique, reprise), adaptateurs `claude`, `vibe`, `opencode`, `zcode` (y compris `loginRequired: true`), **10 fils simultanés dans une même fenêtre (`agent/tab/*`, 5 CLI × 2) avec chevauchement réel + refus explicite du 11e onglet + libération d’emplacement**, et échantillonnage 1 Hz de l’arbre réel `svlight.exe` + `msedgewebview2.exe` + simulateurs (`WorkingSetPrivate` strict sans repli `WorkingSet64`).

### Préparation manuelle d’environnement (`svlight-sim-env.mjs`)

Le script `tools/endurance/svlight-sim-env.mjs` prépare un dépôt temporaire, un profil `VSLIGHT_DATA_DIR` vierge (avec option `--trust` pour pré-poser le marqueur de confiance temporaire) et les variables d’environnement `VSLIGHT_*` pointant vers les simulateurs :

```powershell
node tools/endurance/svlight-sim-env.mjs --powershell --trust | Invoke-Expression
```

## Couverture et limites explicites

### Ce que valide le pilote autonome (`runner.mjs`)

- **Protocoles des cinq outils** : Codex `app-server`, Claude ACP, Vibe ACP, OpenCode ACP, ZCode `app-server --stdio`, ainsi que les actions IA ponctuelles (`editor_action.rs`) et les lanceurs `.cmd`/`.sh`.
- **Scénarios d’endurance protocole** : streaming progressif, 10 fils simultanés avec chevauchement réel mesuré, limite 10/fenêtre + refus du 11e + ouverture dans une 2e fenêtre, autorisations (accepter, refuser, annuler), arrêts propres en cours de flux (`turn/interrupt`, `session/cancel`, `session/stop`), refus de tour concurrent sur un même fil silencieux, verrou d’écrivain inter-processus Codex, `turn/steer`, coupures brutales (avant acceptation + reprise en une seule exécution, après acceptation + preuve historique sans réexécution automatique, en cours de flux + reprise), expiration d’authentification, confinement des écritures de fichiers (refus de `../` et `.git/`).
- **Double vérification indépendante** : chaque exécution est vérifiée côté client **et** rapprochée du journal d’audit écrit indépendamment par les processus simulateurs (`lib/verify.mjs`), avec contrôle OS des processus orphelins.

### Ce que le pilote autonome ne couvre PAS seul (à couvrir sur le vrai binaire `svlight.exe`)

- **Mémoire et CPU de SVLight** : les relevés `resource-samples.ndjson` produits par `runner.mjs` seul mesurent le pilote Node et les processus simulateurs (`resourceSampleScope: "driver-and-simulators-only"`), pas `svlight.exe` ni `msedgewebview2.exe`. Pour mesurer la dérive mémoire réelle H+1 vs H+7 de SVLight, brancher le collecteur `svlight.metrics.v1` (ou `tools/bench/lib.ps1`) sur le vrai binaire.
- **Comportements propres à l’interface et au moteur de groupes** : file d’attente des fils liés dans `ui/thread-exchange.js`, révisions/retraits de décisions `LUC:`, brouillons locaux de l’éditeur, relecteur de mission avec **Tâches auto**, ralentissement d’une seule paire de relais, et mise en veille OS réelle. Les incidents correspondants dans `8h-chaos` sont explicitement déclarés `notExercised` ou `partial` dans le rapport du mode autonome afin de ne jamais masquer ce qui reste à exécuter sur le vrai binaire.

## Interface de mesure partagée et résultats

- Contrat de mesure `svlight.metrics.v1` et interopérabilité `tools/bench/` : [measurement-interface.md](measurement-interface.md)
- Résultats vérifiés de l’essai court sur le véritable binaire `svlight.exe` (et limites constatées) : [real-smoke-results.md](real-smoke-results.md)
