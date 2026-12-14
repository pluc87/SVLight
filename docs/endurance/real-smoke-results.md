# Résultats de l’essai court sur le véritable binaire SVLight

Date de l’essai : 14 décembre 2026 (`2026-12-14T07:49:02Z` → `07:49:16Z`)
Pilote : `tools/endurance/svlight-real-driver.mjs` (voie 2 : WebView2 DevTools IPC)
Binaire mesuré : copie temporaire isolée de `src-tauri/target/release/svlight.exe` (`0.4.0`, commit `594439a`, SHA-256 `aafcfb8dad870153cd4bd04a893e379fad721631678368001299a097fd9c062c`)
Graine : `13122026` · Durée totale : **13,95 s** · Aucun appel payant · Profil et dépôt temporaires isolés (y compris le profil WebView2 placé dans `VSLIGHT_DATA_DIR/webview` par `src-tauri/src/main.rs:429`).

## 1. Contrôles fonctionnels traversés par l’application (9/9 au vert)

Toutes les actions ci-dessous ont traversé le véritable cœur Rust de `svlight.exe` via `desktop_request` (30 routes IPC distinctes) et l’écoute temps réel `vslight-event`, sans aucune interaction graphique DOM/clavier/souris (`uiInteractionsTested: []`) :

| Scénario | Statut | Observation vérifiée |
| --- | --- | --- |
| `real-svlight-trusted-temp-repo` | OK | Fenêtre temporaire prête en **1 893 ms**, `trusted=true` |
| `real-codex-streaming-and-4ids` | OK | 4 deltas reçus, 1 accusé, `turnId` concordant, marqueur présent dans `codex/history` |
| `real-codex-approval` | OK | `vslightDecisions=["accept","decline","cancel","acceptForSession"]`, réponse via `codex/approve`, marqueur `[APPROVAL_ACCEPT]` présent |
| `real-codex-interrupt` | OK | `codex/interrupt` → `status=interrupted`, **0 delta** après arrêt |
| `real-codex-auth-expiry` | OK | Erreur remontée proprement par SVLight : `Connexion Codex requise (session expirée simulée).` |
| `real-codex-crash-resume` | OK | Arrêt brutal après acceptation détecté en **57 ms** (< 10 s), redémarrage, fil rouvert (`codex/open`), preuve historique unique (`codex/history`), reprise fonctionnelle sans réexécution automatique |
| `real-svlight-acp-and-zcode` | OK | `claude`, `vibe`, `opencode` et `zcode` traversés via `desktop_request` (dont `zcode` `loginRequired=true`) |
| `real-svlight-ten-concurrent-tabs-and-11th-refused` | OK | **10 fils simultanés** (`agent/tab/*`, 5 CLI × 2) achevés avec **244 ms de chevauchement réel** ; 11e onglet refusé explicitement (« `10 onglets d’agent sont déjà ouverts. Ferme un onglet pour libérer une place.` ») ; réouverture réussie après fermeture d’un onglet |
| `real-svlight-guard-and-orphans` | OK | **0 processus orphelin** sur les 32 PID suivis après fermeture (`window/close`), **0 incident** sur les instances SVLight préexistantes |

## 2. Rapprochement des identifiants (client + journal indépendant des simulateurs)

- **Intégrité client** : `21/21` messages attendus expliqués (`17` terminés, `2` interrompus, `2` refus d’authentification attendus), `0` manquant, `0` doublon, `0` mauvaise session (`15` sessions distinctes), `0` discordance de `turnId`, `0` orphelin.
- **Journal indépendant des simulateurs** (`sim-audit.ndjson`, 84 lignes) : `20/20` exécutions attendues confirmées (`17` terminées, `1` interrompue, `1` non livrée sur erreur d’auth, `1` coupure après acceptation, `1` échec ZCode attendu), `0` perte, `0` doublon, `0` mauvais routage, `0` ligne malformée.

## 3. Relevés de l’arbre de processus SVLight (à titre indicatif seulement)

Trois échantillons ont été capturés sur l’arbre réel de `svlight.exe` (`3` valides, `0` erreur d’échantillonnage, GPU non additionné à la RAM physique) :

- `T+5,7 s` : 7 processus (1 `svlight`, 6 `msedgewebview2`), `wsComplete=true`, privée résidente = **292,1 Mio**
- `T+9,4 s` : 7 processus, `wsComplete=true`, privée résidente = **295,7 Mio**
- `T+12,9 s` : 32 processus (phase 10 fils simultanés : `svlight` + `msedgewebview2` + lanceurs `.cmd` + Node simulateurs), `wsComplete=false` (le compteur `WorkingSetPrivate` de certains processus CLI courts était indisponible ; aucun repli `WorkingSet64` n’a été substitué).
- Médiane sur les 2 échantillons complets : privée résidente **293,9 Mio** (`editor` 4,8 Mio + `webview` 287,4 Mio) ; privée engagée sur 3 échantillons : **349,3 Mio**.

## 4. Limites et anomalies relevées pendant l’analyse

1. **Échantillonnage trop clairsemé pour conclure sur la mémoire** : seuls 3 échantillons ont été pris sur 13,95 s (car chaque appel `powershell.exe` + CIM prend ~2–3 s), et le pic à 32 processus était `wsComplete=false`. Ces chiffres valident le mécanisme de mesure sans repli silencieux mais ne constituent pas une mesure de stabilité mémoire (réservée aux campagnes dédiées après levée de la suspension).
2. **Collision de `turnId` entre processus simulateurs (corrigée sans relance)** : l’audit du journal brut a montré que les 20 exécutions ne produisaient que 9 `turnId` distincts (`codex-turn-1-2161` réutilisé sur 3 fils et après redémarrage), car le compteur repartait à 1 avec la même graine dans chaque nouveau processus simulateur. Correctif appliqué dans `codex-sim.mjs`, `acp-sim.mjs` et `zcode-sim.mjs` (inclusion de `process.pid` dans le `turnId`, vérifié par `node --check` uniquement ; essai non rejoué).
3. **Scénarios non traversés par l’interface graphique** : aucune interaction DOM/clavier/souris (`uiInteractionsTested: []`), ni gestion de groupes liés / décisions `LUC:` / brouillons éditeur / veille OS dans cet essai court.

## 5. État de conservation et modifications postérieures aux exécutions

- **Artefacts bruts non archivés** : les fichiers JSON/NDJSON bruts produits pendant cet essai dans le dossier temporaire (`report.json`, `resource-samples.ndjson`, `sim-audit.ndjson`, `sim-codex.jsonl`, `telemetry.ndjson`) ont été supprimés lors du nettoyage temporaire. Seule la synthèse chiffrée de ce document est conservée.
- **Modifications vérifiées uniquement en syntaxe (`node --check`) depuis la dernière exécution** (non relancées en raison de la suspension de tous les essais décidée par Luc et FIL-1) :
  - ajout de `process.pid` dans le `turnId` des trois simulateurs (`codex-sim.mjs`, `acp-sim.mjs`, `zcode-sim.mjs`) pour corriger la collision de `turnId` constatée au point 4.2 ;
  - déplacement du calcul `startMs`/`endMs` après le démarrage des 10 fils dans `runner.mjs` (`runSustainedCampaignLoop`), suite à un échec de l’essai accéléré `8h-chaos` (1/35) lorsque le démarrage des 10 processus dépassait la fenêtre de 2 s ;
  - prise en charge de la convention commune `SIM_SEED`/`SIM_LOG` et de l’option `codexMode: "bench-common"` (`sandbox.mjs`, `svlight-sim-env.mjs`, `codex-sim.mjs`, `acp-sim.mjs`, `zcode-sim.mjs`).
- À une éventuelle reprise ultérieure des essais, relancer `node --test "tools/endurance/tests/*.test.mjs"` puis `node tools/endurance/svlight-real-driver.mjs --output-dir <dossier>` pour valider ces trois correctifs par exécution réelle et archiver les artefacts bruts.
