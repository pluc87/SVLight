# Rapport du banc SVLight x VS Code (premiers resultats)

Genere le 2026-12-13T19:30:01.737Z par `tools/bench/report.mjs`.
Donnees brutes : `docs/bench/resultats/raw/`. Protocole : `docs/bench/protocole.md`.
Reference figee : voir `docs/bench/reference.json`.

- Fréquence visée de 1 Hz. Ce rapport historique utilise les derniers 40 % des lignes. La synthèse du README utilise les horodatages réels.
- Memoire privée engagee = PrivateBytes, résidente = WorkingSetPrivate ; chaque PID compté une fois dans l'arbre de sa racine.
- Toutes les lignes sont publiees, y compris consommations superieures et scenarios non comparables.

## Passages realises

| Groupe | App | Passages | Paires | Ordres | Fenêtres médiane | Conversations max | Term. (pilote) | Term. (arbre) | Tours réels (sim) | Démarrage médian | Profil chaud | Résidu (PID) | Incidents garde-fou (dans l'arbre du banc) |
| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | --- |
| A A | svlight | 2 | 1,2 | AB/BA | 1 | 0 | 0 | 2 | 0 | 194 ms | 126 ms | 0 | 0 |
| A A | vscode | 2 | 1,2 | AB/BA | 1 | 0 | 0 | 0 | 0 | 854 ms | 557 ms | 0 | 0 |
| B B-w3 | svlight | 2 | 1,2 | AB/BA | 3 | 0 | 0 | 6 | 0 | 226 ms | - | 0 | 0 |
| B B-w3 | vscode | 2 | 1,2 | AB/BA | 3 | 0 | 0 | 0 | 0 | 856 ms | - | 0 | 0 |
| B B-w5 | svlight | 2 | 1,2 | AB/BA | 5 | 0 | 0 | 0 | 0 | 257 ms | - | 0 | 0 |
| B B-w5 | vscode | 2 | 1,2 | AB/BA | 5 | 0 | 0 | 0 | 0 | 1053 ms | - | 0 | 0 |
| B B | svlight | 2 | 1,2 | AB/BA | 1 | 0 | 0 | 2 | 0 | 191 ms | - | 0 | 0 |
| B B | vscode | 2 | 1,2 | AB/BA | 1 | 0 | 0 | 0 | 0 | 844 ms | - | 0 | 0 |
| C C-c10 | svlight | 2 | 1,2 | AB/BA | 1 | 10 | 0 | 1 | 20 | 191 ms | - | 0 | 0 |
| C C-c10 | vscode | 2 | 1,2 | AB | - | 0 | 0 | 0 | 0 | - | - | 0 | 0 |
| C C-c1 | svlight | 2 | 1,2 | AB/BA | 1 | 1 | 0 | 3 | 2 | 187 ms | - | 0 | 0 |
| C C-c1 | vscode | 2 | 1,2 | AB | - | 0 | 0 | 0 | 0 | - | - | 0 | 0 |
| C C-c5 | svlight | 2 | 1,2 | AB/BA | 1 | 5 | 0 | 1 | 10 | 165 ms | - | 0 | 0 |
| C C-c5 | vscode | 2 | 1,2 | AB | - | 0 | 0 | 0 | 0 | - | - | 0 | 0 |
| D D-c10 | svlight | 2 | 1,2 | AB/BA | 1 | 10 | 0 | 1 | 20 | 188 ms | - | 0 | 0 |
| D D-c10 | vscode | 2 | 1,2 | AB | - | 0 | 0 | 0 | 0 | - | - | 0 | 0 |
| D D-w5-c2 | svlight | 2 | 1,2 | AB/BA | 5 | 10 | 0 | 5 | 20 | 217 ms | - | 0 | 0 |
| D D-w5-c2 | vscode | 2 | 1,2 | AB | - | 0 | 0 | 0 | 0 | - | - | 0 | 0 |
| SIM SIM-t10 | svlight | 2 | 1,2 | AB/BA | 1 | 0 | 10 | 12 | 0 | 176 ms | - | 0 | 0 |
| SIM SIM-t10 | vscode | 2 | 1,2 | AB/BA | 1 | 0 | 10 | 0 | 0 | 980 ms | - | 0 | 0 |
| SIM SIM-t1 | svlight | 2 | 1,2 | AB/BA | 1 | 0 | 1 | 3 | 0 | 167 ms | - | 0 | 0 |
| SIM SIM-t1 | vscode | 2 | 1,2 | AB/BA | 1 | 0 | 1 | 0 | 0 | 826 ms | - | 0 | 0 |
| SIM SIM-t5 | svlight | 2 | 1,2 | AB/BA | 1 | 0 | 5 | 5 | 0 | 169 ms | - | 0 | 0 |
| SIM SIM-t5 | vscode | 2 | 1,2 | AB/BA | 1 | 0 | 5 | 0 | 0 | 968 ms | - | 0 | 0 |

## Detail memoire / CPU par groupe (médianes de passage)

| Groupe | App | Privée engagée | Privée résidente | CPU (cœur) | Processus |
| --- | --- | ---: | ---: | ---: | ---: |
| A A | svlight | 207.9 Mio (204.8 Mio–211.1 Mio) | 467.3 Mio | 0.0 % | 7 |
| A A | vscode | 1669.9 Mio (1615.1 Mio–1724.6 Mio) | 2078.5 Mio | 1.4 % | 12 |
| B B-w3 | svlight | 647.4 Mio (619.0 Mio–675.8 Mio) | 1429.4 Mio | 2.7 % | 21 |
| B B-w3 | vscode | 4761.8 Mio (4601.1 Mio–4922.5 Mio) | 5863.9 Mio | 28.2 % | 31 |
| B B-w5 | svlight | 1040.9 Mio (1038.8 Mio–1042.9 Mio) | 2344.8 Mio | 4.3 % | 35 |
| B B-w5 | vscode | 8241.3 Mio (7890.3 Mio–8592.2 Mio) | 10016.6 Mio | 217.1 % | 48.75 |
| B B | svlight | 206.3 Mio (205.9 Mio–206.7 Mio) | 466.3 Mio | 0.0 % | 7 |
| B B | vscode | 1617.2 Mio (1598.7 Mio–1635.7 Mio) | 2012.1 Mio | 1.5 % | 12 |
| C C-c10 | svlight | 231.9 Mio (229.8 Mio–233.9 Mio) | 159.9 Mio | 0.0 % | 9 |
| C C-c1 | svlight | 229.1 Mio (228.4 Mio–229.7 Mio) | 493.0 Mio | 0.0 % | 9 |
| C C-c5 | svlight | 232.1 Mio (231.2 Mio–233.0 Mio) | 500.5 Mio | 0.0 % | 9 |
| D D-c10 | svlight | 233.8 Mio (231.4 Mio–236.2 Mio) | 504.2 Mio | 0.0 % | 9 |
| D D-w5-c2 | svlight | 1167.1 Mio (1166.8 Mio–1167.5 Mio) | 2470.9 Mio | 0.5 % | 45 |
| SIM SIM-t10 | svlight | 235.4 Mio (233.1 Mio–237.7 Mio) | 527.4 Mio | 0.6 % | 27 |
| SIM SIM-t10 | vscode | 1356.9 Mio (1279.8 Mio–1434.1 Mio) | 1795.9 Mio | 4.0 % | 12.5 |
| SIM SIM-t1 | svlight | 213.2 Mio (213.0 Mio–213.3 Mio) | 436.9 Mio | 0.4 % | 9 |
| SIM SIM-t1 | vscode | 1727.5 Mio (1672.2 Mio–1782.8 Mio) | 2145.6 Mio | 0.4 % | 12 |
| SIM SIM-t5 | svlight | 221.4 Mio (221.2 Mio–221.7 Mio) | 458.4 Mio | 1.2 % | 17 |
| SIM SIM-t5 | vscode | 1606.7 Mio (1563.5 Mio–1650.0 Mio) | 2030.6 Mio | 10.5 % | 12 |

## Comparaisons SVLight / VS Code (paires comparables uniquement)

| Scénario | Config | Privée SVLight | Privée VS Code | Ratio SVLight/VS Code | Ratio résidente | Ratio CPU | Variabilité | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| A | A | 207.9 Mio | 1669.9 Mio | 0.125 | 0.225 | 0.000 | 0.07 | comparable |
| B | B | 206.3 Mio | 1617.2 Mio | 0.128 | 0.232 | 0.000 | 0.02 | comparable |
| B | B-w3 | 647.4 Mio | 4761.8 Mio | 0.136 | 0.244 | 0.097 | 0.09 | comparable |
| B | B-w5 | 1040.9 Mio | 8241.3 Mio | 0.126 | 0.234 | 0.020 | 0.09 | comparable |
| C | C-c1 | - | - | - | - | - | - | non comparable (conserve) |
| C | C-c10 | - | - | - | - | - | - | non comparable (conserve) |
| C | C-c5 | - | - | - | - | - | - | non comparable (conserve) |
| D | D-c10 | - | - | - | - | - | - | non comparable (conserve) |
| D | D-w5-c2 | - | - | - | - | - | - | non comparable (conserve) |
| SIM | SIM-t1 | 213.2 Mio | 1727.5 Mio | 0.123 | 0.204 | 1.013 | 0.06 | non comparable : charge reelle dans l'arbre différente (terminaux SVLight=3, VS Code=0) |
| SIM | SIM-t10 | 235.4 Mio | 1356.9 Mio | 0.174 | 0.294 | 0.146 | 0.11 | non comparable : charge reelle dans l'arbre différente (terminaux SVLight=12, VS Code=0) |
| SIM | SIM-t5 | 221.4 Mio | 1606.7 Mio | 0.138 | 0.226 | 0.111 | 0.05 | non comparable : charge reelle dans l'arbre différente (terminaux SVLight=5, VS Code=0) |

## Scenarios non comparables (conserves)

- **C C-c1 — vscode** (paire 1) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **C C-c1 — vscode** (paire 2) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **C C-c10 — vscode** (paire 1) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **C C-c10 — vscode** (paire 2) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **C C-c5 — vscode** (paire 1) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **C C-c5 — vscode** (paire 2) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **D D-c10 — vscode** (paire 1) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **D D-c10 — vscode** (paire 2) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **D D-w5-c2 — vscode** (paire 1) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.
- **D D-w5-c2 — vscode** (paire 2) : VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree.

## Garde-fous

Aucun processus preexistant n'a disparu ou ete remplace pendant la campagne. Aucun residu de processus lance par le banc au-dela du relevé final.

## Coûts marginaux (médianes de groupe, après stabilisation)

Par fenêtre (scénario B, profils isolés) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |
| svlight | 1 → 3 fenêtres | +441.1 Mio privée engagée | +963.1 Mio privée résidente | +220.5 Mio/fenêtre |
| svlight | 3 → 5 fenêtres | +393.4 Mio privée engagée | +915.4 Mio privée résidente | +196.7 Mio/fenêtre |
| vscode | 1 → 3 fenêtres | +3144.6 Mio privée engagée | +3851.8 Mio privée résidente | +1572.3 Mio/fenêtre |
| vscode | 3 → 5 fenêtres | +3479.5 Mio privée engagée | +4152.7 Mio privée résidente | +1739.8 Mio/fenêtre |

Par fenêtre (scénario BS, profil partagé) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |


Par conversation (scénario C, charge réelle simulée, SVLight) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |
| svlight | 1 → 5 conversations | +3.1 Mio privée engagée | +7.5 Mio privée résidente | +0.8 Mio/conversation |
| svlight | 5 → 10 conversations | +-0.3 Mio privée engagée | +-340.6 Mio privée résidente | +-0.1 Mio/conversation |

## Vérification des fenêtres (EnumWindows) et anomalies

Chaque fenêtre ouverte par le banc devait afficher un projet attendu (repo1..repoN). Titres constatés et anomalies :

**Asymétrie qualifiée** : en scénario BS (profil partagé), les fenêtres SVLight (route `window/new`) réutilisent le même dossier et affichent toutes le même projet (repo1), tandis que les fenêtres VS Code (`--new-window`) affichent des projets distincts (repo1..repoN). Les lignes BS ne sont donc pas une comparaison multi-projets à charge strictement identique ; seul le scénario B en profils isolés l'est (projet distinct par fenêtre des deux côtés).

| Groupe | App | Fenêtres max vues | Titres constatés | Anomalies de titre |
| --- | --- | ---: | --- | --- |
| A A | svlight | 0 |  | 0 |
| A A | vscode | 0 |  | 0 |
| B B-w3 | svlight | 0 |  | 0 |
| B B-w3 | vscode | 0 |  | 0 |
| B B-w5 | svlight | 0 |  | 0 |
| B B-w5 | vscode | 0 |  | 0 |
| B B | svlight | 0 |  | 0 |
| B B | vscode | 0 |  | 0 |
| C C-c10 | svlight | 0 |  | 0 |
| C C-c1 | svlight | 0 |  | 0 |
| C C-c5 | svlight | 0 |  | 0 |
| D D-c10 | svlight | 0 |  | 0 |
| D D-w5-c2 | svlight | 0 |  | 0 |
| SIM SIM-t10 | svlight | 0 |  | 0 |
| SIM SIM-t10 | vscode | 0 |  | 0 |
| SIM SIM-t1 | svlight | 0 |  | 0 |
| SIM SIM-t1 | vscode | 0 |  | 0 |
| SIM SIM-t5 | svlight | 0 |  | 0 |
| SIM SIM-t5 | vscode | 0 |  | 0 |

Anomalies de mesure (valeurs aberrantes conservées, min–max publiés ci-dessus) :

Aucune valeur aberrante (> 2× la médiane) sur les mémoires privées engagées.

## CPU : rafale de démarrage vs régime stabilisé

Le CPU est un % d'un cœur sommé sur l'arbre. Les fortes valeurs (ex. 217 % constatés à 5 fenêtres VS Code sur 25 s) correspondent à la rafale de démarrage capturée dans la fenêtre de « stabilisation » : jusqu'à 1303 % d'un cœur (~13 cœurs) au lancement de 5 instances, puis retour à 0. Cette campagne utilise une durée plus longue ; les médianes publiées ci-dessus sont prises sur le dernier 40 % de chaque passage.
