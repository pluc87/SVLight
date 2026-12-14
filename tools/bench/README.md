# Banc de comparaison SVLight × VS Code (chantier 4)

Tout le banc vit ici (`tools/bench/`) et ne produit des fichiers que dans
`docs/bench/`. Le protocole est figé dans `docs/bench/protocole.md` **avant**
les résultats.

## Ordre d'exécution

```powershell
# 1. Figer la référence 594439a (commit + hash du binaire + machine) — une fois, avant toute optimisation
pwsh -NoProfile -File tools/bench/freeze-reference.ps1

# 2. Campagne courte (essais temporaires, ~20-40 min) ou complète (6 paires, plusieurs heures)
pwsh -NoProfile -File tools/bench/run-bench.ps1 -Pairs 2 -DurationSec 30 -ResidualSec 20
pwsh -NoProfile -File tools/bench/run-bench.ps1 -Pairs 6 -DurationSec 120 -ResidualSec 300

# 3. Rapport (Markdown + CSV) à partir des données brutes
node tools/bench/report.mjs
```

## Un seul passage à la main

```powershell
pwsh -NoProfile -File tools/bench/run-passage.ps1 -App svlight -Scenario C -Conversations 5 `
     -DurationSec 45 -ResidualSec 30 -PassageId C-c5-svlight-p1 -Order AB -Pair 1 `
     -OutDir docs/bench/resultats/raw
```

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `lib.ps1` | arbres de processus sans double comptage, échantillonnage 1 Hz (mémoire privée engagée/résidente, CPU, fenêtres), garde-fous PID |
| `fixtures.ps1` | dépôts synthétiques déterministes, marqueurs de confiance temporaires, wrapper du simulateur |
| `sim-codex.mjs` | CLI Codex simulée (`app-server` JSON-RPC), réponses déterministes journalisées — charge réelle de conversations, aucun appel payant |
| `sim-traffic.mjs` | générateur de trafic terminal déterministe — charge simulée |
| `drive-svlight.mjs` | pilote headless SVLight via DevTools WebView2 (routes IPC `codex/*`, `terminal/*`) |
| `drive-vscode.mjs` | pilote best-effort VS Code via `--remote-debugging-port` (terminaux intégrés) |
| `run-passage.ps1` | un passage : lancement suivi, mesures, démantèlement propre |
| `run-bench.ps1` | campagne complète, alternance AB/BA des paires |
| `report.mjs` | données brutes → `docs/bench/resultats/rapport.md` + `metriques.csv` |
| `freeze-reference.ps1` | fige commit 594439a + binaire + configuration machine |

## Règles de sécurité (appliquées par le code)

- Ne jamais fermer une fenêtre préexistante : seuls les PID lancés par le banc
  sont tués, après vérification du `StartTime` ; les PID présents avant chaque
  passage sont relevés et vérifiés après.
- Profils isolés temporaires uniquement (`VSLIGHT_DATA_DIR`, `--user-data-dir`,
  `CODEX_HOME`, `CODEX` simulé via `VSLIGHT_CODEX`) ; aucun profil utilisateur
  réel n'est lu ni modifié.
- Aucun appel à un modèle payant : conversations réelles uniquement avec le
  simulateur local.
