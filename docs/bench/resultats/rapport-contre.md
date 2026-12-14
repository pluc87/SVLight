# Rapport du banc SVLight x VS Code (premiers resultats)

Genere le 2026-12-13T19:30:02.180Z par `tools/bench/report.mjs`.
Donnees brutes : `docs/bench/resultats/raw-contre/`. Protocole : `docs/bench/protocole.md`.
Reference figee : voir `docs/bench/reference.json`.

- Fréquence visée de 1 Hz. Ce rapport historique utilise les derniers 40 % des lignes. La synthèse du README utilise les horodatages réels.
- Memoire privée engagee = PrivateBytes, résidente = WorkingSetPrivate ; chaque PID compté une fois dans l'arbre de sa racine.
- Toutes les lignes sont publiees, y compris consommations superieures et scenarios non comparables.

## Passages realises

| Groupe | App | Passages | Paires | Ordres | Fenêtres médiane | Conversations max | Term. (pilote) | Term. (arbre) | Tours réels (sim) | Démarrage médian | Profil chaud | Résidu (PID) | Incidents garde-fou (dans l'arbre du banc) |
| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | --- |
| BS BS-w3 | svlight | 6 | 1,2,3,4,5,6 | AB/BA | 3 | 0 | 0 | 0 | 0 | 166 ms | - | 0 | 0 |
| BS BS-w3 | vscode | 6 | 1,2,3,4,5,6 | AB/BA | 3 | 0 | 0 | 0 | 0 | 902 ms | - | 0 | 0 |
| BS BS-w5 | svlight | 6 | 1,2,3,4,5,6 | AB/BA | 5 | 0 | 0 | 0 | 0 | 188 ms | - | 0 | 0 |
| BS BS-w5 | vscode | 6 | 1,2,3,4,5,6 | AB/BA | 5 | 0 | 0 | 0 | 0 | 892 ms | - | 1 | 0 |
| BS BS | svlight | 6 | 1,2,3,4,5,6 | AB/BA | 1 | 0 | 0 | 2 | 0 | 203 ms | - | 0 | 0 |
| BS BS | vscode | 6 | 1,2,3,4,5,6 | AB/BA | 1 | 0 | 0 | 0 | 0 | 1025 ms | - | 0 | 0 |

## Detail memoire / CPU par groupe (médianes de passage)

| Groupe | App | Privée engagée | Privée résidente | CPU (cœur) | Processus |
| --- | --- | ---: | ---: | ---: | ---: |
| BS BS-w3 | svlight | 339.7 Mio (333.7 Mio–353.8 Mio) | 240.5 Mio | 0.4 % | 9 |
| BS BS-w3 | vscode | 2456.7 Mio (2408.6 Mio–2507.8 Mio) | 1795.5 Mio | 33.6 % | 20 |
| BS BS-w5 | svlight | 467.7 Mio (465.8 Mio–472.7 Mio) | 329.3 Mio | 0.7 % | 11 |
| BS BS-w5 | vscode | 3687.0 Mio (3633.6 Mio–3906.7 Mio) | 2728.3 Mio | 44.1 % | 26 |
| BS BS | svlight | 208.4 Mio (207.0 Mio–210.6 Mio) | 154.4 Mio | 0.3 % | 7 |
| BS BS | vscode | 1258.9 Mio (1211.8 Mio–1373.8 Mio) | 899.4 Mio | 10.1 % | 12 |

## Comparaisons SVLight / VS Code (paires comparables uniquement)

| Scénario | Config | Privée SVLight | Privée VS Code | Ratio SVLight/VS Code | Ratio résidente | Ratio CPU | Variabilité | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| BS | BS | 208.4 Mio | 1258.9 Mio | 0.166 | 0.172 | 0.025 | 0.13 | comparable |
| BS | BS-w3 | 339.7 Mio | 2456.7 Mio | 0.138 | 0.134 | 0.012 | 0.06 | comparable |
| BS | BS-w5 | 467.7 Mio | 3687.0 Mio | 0.127 | 0.121 | 0.016 | 0.07 | comparable |

## Scenarios non comparables (conserves)

Aucun.

## Garde-fous

Aucun processus preexistant n'a disparu ou ete remplace pendant la campagne. Aucun residu de processus lance par le banc au-dela du relevé final.

## Coûts marginaux (médianes de groupe, après stabilisation)

Par fenêtre (scénario B, profils isolés) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |


Par fenêtre (scénario BS, profil partagé) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |
| svlight | 1 → 3 fenêtres | +131.2 Mio privée engagée | +86.1 Mio privée résidente | +65.6 Mio/fenêtre |
| svlight | 3 → 5 fenêtres | +128.0 Mio privée engagée | +88.8 Mio privée résidente | +64.0 Mio/fenêtre |
| vscode | 1 → 3 fenêtres | +1197.8 Mio privée engagée | +896.1 Mio privée résidente | +598.9 Mio/fenêtre |
| vscode | 3 → 5 fenêtres | +1230.3 Mio privée engagée | +932.8 Mio privée résidente | +615.2 Mio/fenêtre |

Par conversation (scénario C, charge réelle simulée, SVLight) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |


## Vérification des fenêtres (EnumWindows) et anomalies

Chaque fenêtre ouverte par le banc devait afficher un projet attendu (repo1..repoN). Titres constatés et anomalies :

**Asymétrie qualifiée** : en scénario BS (profil partagé), les fenêtres SVLight (route `window/new`) réutilisent le même dossier et affichent toutes le même projet (repo1), tandis que les fenêtres VS Code (`--new-window`) affichent des projets distincts (repo1..repoN). Les lignes BS ne sont donc pas une comparaison multi-projets à charge strictement identique ; seul le scénario B en profils isolés l'est (projet distinct par fenêtre des deux côtés).

| Groupe | App | Fenêtres max vues | Titres constatés | Anomalies de titre |
| --- | --- | ---: | --- | --- |
| BS BS-w3 | svlight | 3 | « SVLight · repo1 (3) », « SVLight · repo1 (2) », « SVLight · repo1 » | 0 |
| BS BS-w3 | vscode | 3 | « Welcome - repo2 - Visual Studio Code », « repo1 - Visual Studio Code », « Welcome - repo3 - Visual Studio Code », « Welcome - repo1 - Visual Studio Code », « repo3 - Visual Studio Code », « repo2 - Visual Studio Code », … | 0 |
| BS BS-w5 | svlight | 5 | « SVLight · repo1 (5) », « SVLight · repo1 (4) », « SVLight · repo1 (3) », « SVLight · repo1 (2) », « SVLight · repo1 » | 0 |
| BS BS-w5 | vscode | 5 | « repo2 - Visual Studio Code », « Welcome - repo4 - Visual Studio Code », « Welcome - repo3 - Visual Studio Code », « Welcome - repo5 - Visual Studio Code », « Welcome - repo1 - Visual Studio Code », « Welcome - repo2 - Visual Studio Code », … | 0 |
| BS BS | svlight | 1 | « SVLight · repo1 » | 0 |
| BS BS | vscode | 1 | « Welcome - repo1 - Visual Studio Code », « repo1 - Visual Studio Code », « Visual Studio Code » | Fenetre inattendue: 'Visual Studio Code' (attendu: repo1) |

Anomalies de mesure (valeurs aberrantes conservées, min–max publiés ci-dessus) :

Aucune valeur aberrante (> 2× la médiane) sur les mémoires privées engagées.

## CPU : rafale de démarrage vs régime stabilisé

Le CPU est un % d'un cœur sommé sur l'arbre. Les fortes valeurs (ex. 217 % constatés à 5 fenêtres VS Code sur 25 s) correspondent à la rafale de démarrage capturée dans la fenêtre de « stabilisation » : jusqu'à 1303 % d'un cœur (~13 cœurs) au lancement de 5 instances, puis retour à 0. Cette campagne utilise une durée plus longue ; les médianes publiées ci-dessus sont prises sur le dernier 40 % de chaque passage.
