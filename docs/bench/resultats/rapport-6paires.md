# Rapport du banc SVLight x VS Code (premiers resultats)

Genere le 2026-12-13T19:30:01.962Z par `tools/bench/report.mjs`.
Donnees brutes : `docs/bench/resultats/raw-6paires/`. Protocole : `docs/bench/protocole.md`.
Reference figee : voir `docs/bench/reference.json`.

- Fréquence visée de 1 Hz. Ce rapport historique utilise les derniers 40 % des lignes. La synthèse du README utilise les horodatages réels.
- Memoire privée engagee = PrivateBytes, résidente = WorkingSetPrivate ; chaque PID compté une fois dans l'arbre de sa racine.
- Toutes les lignes sont publiees, y compris consommations superieures et scenarios non comparables.

## Passages realises

| Groupe | App | Passages | Paires | Ordres | Fenêtres médiane | Conversations max | Term. (pilote) | Term. (arbre) | Tours réels (sim) | Démarrage médian | Profil chaud | Résidu (PID) | Incidents garde-fou (dans l'arbre du banc) |
| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | --- |
| B B-w3 | svlight | 6 | 1,2,3,4,5,6 | AB/BA | 3 | 0 | 0 | 6 | 0 | 209 ms | - | 0 | 0 |
| B B-w3 | vscode | 6 | 1,2,3,4,5,6 | AB/BA | 3 | 0 | 0 | 50 | 0 | 1018 ms | - | 0 | 0 |
| B B-w5 | svlight | 6 | 1,2,3,4,5,6 | AB/BA | 5 | 0 | 0 | 9 | 0 | 255 ms | - | 0 | 0 |
| B B-w5 | vscode | 6 | 1,2,3,4,5,6 | AB/BA | 5 | 0 | 0 | 0 | 0 | 1156 ms | - | 0 | 0 |
| B B | svlight | 6 | 1,2,3,4,5,6 | AB/BA | 1 | 0 | 0 | 2 | 0 | 196 ms | - | 0 | 0 |
| B B | vscode | 6 | 1,2,3,4,5,6 | AB/BA | 1 | 0 | 0 | 0 | 0 | 1027 ms | - | 0 | 0 |

## Detail memoire / CPU par groupe (médianes de passage)

| Groupe | App | Privée engagée | Privée résidente | CPU (cœur) | Processus |
| --- | --- | ---: | ---: | ---: | ---: |
| B B-w3 | svlight | 628.5 Mio (624.4 Mio–633.1 Mio) | 468.2 Mio | 0.1 % | 21 |
| B B-w3 | vscode | 3900.4 Mio (3738.7 Mio–10924.7 Mio) | 2783.5 Mio | 42.8 % | 31 |
| B B-w5 | svlight | 1046.6 Mio (1044.8 Mio–1053.8 Mio) | 784.8 Mio | 2.1 % | 35 |
| B B-w5 | vscode | 7464.8 Mio (7236.7 Mio–8174.1 Mio) | 5992.6 Mio | 54.9 % | 53 |
| B B | svlight | 208.7 Mio (207.0 Mio–212.3 Mio) | 153.5 Mio | 0.0 % | 7 |
| B B | vscode | 1245.6 Mio (1237.8 Mio–1330.4 Mio) | 889.5 Mio | 7.8 % | 12 |

## Comparaisons SVLight / VS Code (paires comparables uniquement)

| Scénario | Config | Privée SVLight | Privée VS Code | Ratio SVLight/VS Code | Ratio résidente | Ratio CPU | Variabilité | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| B | B | 208.7 Mio | 1245.6 Mio | 0.168 | 0.173 | 0.000 | 0.07 | comparable |
| B | B-w3 | 628.5 Mio | 3900.4 Mio | 0.161 | 0.168 | 0.003 | 1.84 | resultat non concluant (variabilite >= ecart) |
| B | B-w5 | 1046.6 Mio | 7464.8 Mio | 0.140 | 0.131 | 0.039 | 0.13 | comparable |

## Scenarios non comparables (conserves)

Aucun.

## Garde-fous

Aucun processus preexistant n'a disparu ou ete remplace pendant la campagne. Aucun residu de processus lance par le banc au-dela du relevé final.

## Coûts marginaux (médianes de groupe, après stabilisation)

Par fenêtre (scénario B, profils isolés) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |
| svlight | 1 → 3 fenêtres | +419.8 Mio privée engagée | +314.7 Mio privée résidente | +209.9 Mio/fenêtre |
| svlight | 3 → 5 fenêtres | +418.1 Mio privée engagée | +316.6 Mio privée résidente | +209.0 Mio/fenêtre |
| vscode | 1 → 3 fenêtres | +2654.8 Mio privée engagée | +1894.0 Mio privée résidente | +1327.4 Mio/fenêtre |
| vscode | 3 → 5 fenêtres | +3564.4 Mio privée engagée | +3209.1 Mio privée résidente | +1782.2 Mio/fenêtre |

Par fenêtre (scénario BS, profil partagé) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |


Par conversation (scénario C, charge réelle simulée, SVLight) :

| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |
| --- | --- | ---: | ---: | ---: |


## Vérification des fenêtres (EnumWindows) et anomalies

Chaque fenêtre ouverte par le banc devait afficher un projet attendu (repo1..repoN). Titres constatés et anomalies :

**Asymétrie qualifiée** : en scénario BS (profil partagé), les fenêtres SVLight (route `window/new`) réutilisent le même dossier et affichent toutes le même projet (repo1), tandis que les fenêtres VS Code (`--new-window`) affichent des projets distincts (repo1..repoN). Les lignes BS ne sont donc pas une comparaison multi-projets à charge strictement identique ; seul le scénario B en profils isolés l'est (projet distinct par fenêtre des deux côtés).

| Groupe | App | Fenêtres max vues | Titres constatés | Anomalies de titre |
| --- | --- | ---: | --- | --- |
| B B-w3 | svlight | 0 |  | 0 |
| B B-w3 | vscode | 0 |  | 0 |
| B B-w5 | svlight | 0 |  | 0 |
| B B-w5 | vscode | 0 |  | 0 |
| B B | svlight | 0 |  | 0 |
| B B | vscode | 0 |  | 0 |

Anomalies de mesure (valeurs aberrantes conservées, min–max publiés ci-dessus) :

- B B-w3 vscode : max 10924.7 Mio contre médiane 3900.4 Mio (dispersion publiée, valeur conservée).

## CPU : rafale de démarrage vs régime stabilisé

Le CPU est un % d'un cœur sommé sur l'arbre. Les fortes valeurs (ex. 217 % constatés à 5 fenêtres VS Code sur 25 s) correspondent à la rafale de démarrage capturée dans la fenêtre de « stabilisation » : jusqu'à 1303 % d'un cœur (~13 cœurs) au lancement de 5 instances, puis retour à 0. Cette campagne utilise une durée plus longue ; les médianes publiées ci-dessus sont prises sur le dernier 40 % de chaque passage.
