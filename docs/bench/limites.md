# Limites connues du banc — première campagne

Ce document est tenu à jour à chaque campagne. Les seuils et charges du plan
sont des estimations révisées après le premier essai.

## Portée de la première campagne

- Campagne courte : 2 paires de passages AB/BA par scénario (le protocole
  prévoit 6 paires pour la campagne complète), échantillonnage 25 s + résidu
  15 s. Les médianes sont donc provisoires ; un écart inférieur à la
  variabilité des passages est publié « résultat non concluant ».
- Profils neufs à chaque passage (démarrage à froid) ; le scénario A mesure
  aussi un second lancement sur profil réchauffé.

## Charge simulée vs charge réelle

- **Charge réelle (séries C et D)** : vraies conversations SVLight pilotées par
  les routes IPC, avec la CLI simulée `sim-codex.mjs` branchée via
  `VSLIGHT_CODEX` (Node + `app-server.js` déposé dans le dépôt d'essai).
  Les tours sont réellement exécutés et journalisés (`sim-codex-*.jsonl`).
  Aucun appel à un modèle payant n'est fait.
- **Charge simulée (série SIM)** : terminaux exécutant `sim-traffic.mjs`.
  Côté SVLight via les routes `terminal/start` + `terminal/input` ; côté
  VS Code via le port de debug Electron (ouverture du terminal intégré par
  envoi de touches). Si ce pilotage échoue, le passage est déclaré non
  comparable avec le motif, jamais ignoré.
- **Charge réelle avec un vrai modèle** : non exécutée (aucun appel payant
  autorisé, aucun budget défini). Protocole prêt : même modèle, même tâche,
  budget et durée fixés avant lancement, profils temporaires identiques.

## Non comparables

- VS Code n'a aucune intégration d'agent active sans compte Copilot : les
  séries C et D sont déclarées **non comparables** pour VS Code (motif
  consigné dans chaque passage). Aucune fenêtre ni profil utilisateur réel
  n'est touché.
- Dix onglets ouverts ne sont jamais comptés comme dix tours actifs : le banc
  distingue conversations ouvertes (état du pilote) et tours terminés
  (journal du simulateur). Dans une fenêtre SVLight, un seul fil est
  écrivain à la fois ; la simultanéité réelle des tours n'apparaît qu'entre
  fenêtres (série D).

## Mesures

- Démarrage : mesuré jusqu'à la première fenêtre avec titre (100 ms) ; pour
  SVLight, jusqu'à la page DevTools prête (`tReadyMs`). VS Code est mesuré
  seulement jusqu'au titre de fenêtre : son premier plan peut continuer à
  charger après ; la comparaison de démarrage est donc asymétrique, indiquée
  comme telle dans le rapport.
- Latence de frappe (frappe → affichage) et de bascule de fil : non mesurée
  dans cette campagne (pas de saisie synthétique fiable via CDP validée).
  Prévue en suite via `Input.dispatchKeyEvent` + mesure de rendu.
- CPU : pourcentage d'un cœur, calculé par delta de `TotalProcessorTime` ;
  le pourcentage de tous les cœurs est aussi produit.
- La mémoire GPU n'est pas mesurée ni additionnée.

## Environnement et effets de bord

- VS Code partage un stockage d'état entre instances
  (`%USERPROFILE%\.vscode-shared\sharedStorage\state.vscdb`, préexistant,
  non créé par le banc) même avec `--user-data-dir` isolé. Le profil
  utilisateur (`--user-data-dir`) et les extensions (`--extensions-dir`)
  restent temporaires. Aucun compte n'est connecté.
- Le binaire SVLight mesuré est `src-tauri/target/release/svlight.exe` (hash
  figé dans `reference.json`), construit le 13/12 à 14:44, juste après le
  commit `594439a` (14:41). L'arbre de travail contient depuis les
  modifications des autres lots ; le binaire ne les contient pas. Pour une
  référence 100 % propre, reconstruire dans un worktree épinglé à `594439a`.
- Répertoires de mise au point laissés dans `docs/bench/t/` et
  `docs/bench/t2/` (fichiers de test du pont Node) ; sans effet sur les
  mesures.

## Garde-fous vérifiés à chaque passage

- Aucun processus préexistant n'est arrêté (snapshot PID + `StartTime`
  vérifié avant/après) ; seuls les PID lancés par le banc sont tués.
- Aucun processus orphelin après démantèlement (série F, `residual.csv`) :
  résidu 0 sur les 48 passages de la première campagne.
- Les « disparitions » relevées par le garde-fou brut sont des processus
  d'autres agents (node, webview) qui se sont arrêtés seuls pendant la
  campagne ; aucune d'elles n'a jamais appartenu à l'arbre d'un passage
  (vérifié PID par PID contre `samples.csv`). Le rapport ne retient comme
  incident que les PID présents dans l'arbre du banc : 0 incident réel.

## Résultats de la première campagne (13/12/2026, 2 paires AB/BA, 48 passages)

Voir `docs/bench/resultats/rapport.md` et `metriques.csv`. Synthèse :

- Fenêtre de base (scénarios A/B à 1 fenêtre) : SVLight ~207 Mio de mémoire
  privée engagée, ~190-260 ms de démarrage ; VS Code ~1,62-1,67 Gio,
  ~850-1050 ms. Ratio SVLight/VS Code ≈ 0,13 sur la privée engagée.
- Fenêtres multiples (B à 3 et 5 fenêtres) : SVLight ~647 Mio (3 fen.) et
  ~1041 Mio (5 fen.), soit ~207 Mio par fenêtre ; VS Code ~4,76 Gio et
  ~8,24 Gio. Coût marginal d'une fenêtre ~7-8 fois plus faible côté SVLight.
- Conversations (C, charge réelle simulée) : 1 → 10 conversations dans une
  fenêtre SVLight : ~229 → ~232 Mio (un seul processus CLI simulé par
  fenêtre ; 20 tours exécutés et journalisés sur 2 passages à 10 fils).
  VS Code : non comparable (déclaré, motif consigné).
- Répartition (D) : 5 fenêtres × 2 conversations ≈ 1167 Mio, cohérent avec
  5 fenêtres de base + 2 fils chacune.
- Charge simulée (SIM) : 10 terminaux côté SVLight = 10 processus shell réels
  (~235 Mio au total) ; côté VS Code le pilotage clavier a ouvert les panneaux
  mais aucun processus terminal n'apparaît dans l'arbre : la comparaison
  cross-app SIM est déclarée **non comparable** (charges constatées
  différentes), les chiffres par app restent publiés. Correction apportée
  pour les prochaines campagnes (`\r` et non `\n` pour valider la commande
  dans le PTY).
- Aucun résultat défavorable à SVLight n'a été constaté sur les métriques
  mesurées ; les scénarios non comparables (C/D côté VS Code, SIM cross-app)
  sont conservés tels quels dans le rapport.

## Contre-épreuve du 13/12 (profil temporaire partagé, addendum protocolaire §8)

Résultats dans `docs/bench/resultats/rapport-contre.md` (raw-contre/, 8 passages,
2 paires AB/BA, scénarios BS à 3 et 5 fenêtres) :

- SVLight, 1 instance + `window/new` : 3 fenêtres = 337 Mio engagées / 9
  processus ; 5 fenêtres = 467 Mio / 11 processus. Coût marginal ≈ +65 Mio
  par fenêtre supplémentaire (un seul processus cœur, une WebView2 par fenêtre).
- VS Code, même `--user-data-dir` + `--new-window` : 3 fenêtres = 2457 Mio /
  20 processus ; 5 fenêtres = 3673 Mio / 26 processus. Coût marginal ≈
  +600-900 Mio par fenêtre (renderers + utilitaires par fenêtre, processus
  partagés comptés une fois).
- Les résultats de la première campagne restent séparés (`raw/`,
  `rapport.md`) ; les campagnes 6 paires et contre-épreuve ont leurs propres
  répertoires (`raw-6paires/`, `raw-contre/`) et rapports suffixés.

## Campagne 6 paires (1/3/5 fenêtres, 13/12, raw-6paires/)

`rapport-6paires.md` : 36 passages, 6 paires AB/BA, 45 s d'échantillonnage.
Privée engagée médiane après stabilisation : 1 fenêtre 208,7 Mio (SVLight) vs
1245,6 Mio (VS Code), ratio 0,168 ; 3 fenêtres 628,5 vs 3900,4 Mio, ratio 0,161
(verdict « non concluant » sur ce scénario à cause d'un passage aberrant VS Code
à 10924 Mio, conservé tel quel) ; 5 fenêtres 1046,6 vs 7464,8 Mio, ratio 0,140.
Coût marginal par fenêtre : ~+209 Mio côté SVLight, +1327 à +1782 Mio côté
VS Code. Démarrage médian : ~196-255 ms (SVLight) vs ~1018-1156 ms (VS Code).

## Campagne 6 paires en profil partagé (BS, 13/12, raw-contre/ complété)

`rapport-contre.md` : 36 passages au total (6 paires AB/BA × {1, 3, 5 fenêtres}
× {SVLight, VS Code}), 45 s de stabilisation, paramètres identiques ; les
passages BSw3/BSw5 p1-p2 de la première contre-épreuve ont été réutilisés tels
quels (protocole strictement compatible). Résultats médians (privée engagée) :
1 fenêtre 208,4 vs 1258,9 Mio (ratio 0,166) ; 3 fenêtres 339,7 vs 2456,7 Mio
(0,138) ; 5 fenêtres 467,7 vs 3687,0 Mio (0,127) — toutes les paires sont
« comparables » (variabilité < écart). Coût marginal par fenêtre en profil
partagé : +65 Mio SVLight, +599-615 Mio VS Code. Vérification des fenêtres par
`EnumWindows` : chaque fenêtre affichait bien le projet attendu (titres
« SVLight · repo1 (n) » / « repoN - Visual Studio Code »), 0 anomalie de titre,
sauf une fenêtre « Visual Studio Code » transitoire sans dossier au
lancement. Aucune valeur aberrante (> 2× médiane) dans cette campagne.
Exclusivité des mesures coordonnée avec FIL-7 (relais avant/après campagne).

## Synthèse finale sur horodatages réels (13/12)

`docs/bench/synthese-readme.md` utilise désormais les médianes calculées sur la
fenêtre de stabilisation définie par les horodatages réels (dernier 40 % de la
durée réelle, par passage, via `analyse-temporelle.csv`) : profils isolés
208,7 / 628,5 / 1046,6 Mio (SVLight) contre 1245,5 / 3836,2 / 6488,0 Mio
(VS Code) à 1/3/5 fenêtres ; profil partagé 208,4 / 339,7 / 467,6 Mio contre
1257,7 / 2456,7 / 3698,0 Mio. Dispersion min-max publiée entre parenthèses.

## Analyse temporelle (demande FIL-1, 13/12)

`docs/bench/resultats/analyse-temporelle.md` + `.csv` (outil :
`tools/bench/analyse-temporelle.mjs`) — mesures originales intactes.
Sur les 110 passages des trois campagnes : la boucle visait 1 Hz mais chaque
échantillon exécute plusieurs requêtes WMI + EnumWindows, donc la **fréquence
effective constatée est de 0,15 à 1,04 Hz** (médiane d'intervalle souvent
~2-3 s, p95 ~2-6 s, **trou maximal 13,0 s** ; le trou de ~6 s signalé sur
Bw5-vscode-p1 est bien présent dans les horodatages). La fenêtre de
stabilisation est redéfinie sur les **horodatages réels** (dernier 40 % de la
durée réelle du passage) et les statistiques y sont recalculées échantillon par
échantillon : l'écart relatif avec le calcul sur le passage entier est publié
(ex. BSw5-vscode-p1 : 3712 Mio en fenêtre stabilisée contre 5162 Mio sur le
passage entier, soit -28 %, la rafale de démarrage faussant la médiane globale).
La couverture de la fenêtre stabilisée est documentée passage par passage
(rapport couverture vs 1 Hz théorique). Recommandation retenue pour la suite :
période fixe de 2 s par échantillon pour une fréquence régulière.

## Asymétrie « profil partagé » et résidu de 1 PID (corrections FIL-1, 13/12)

- **Asymétrie qualifiée** : dans le scénario BS (profil partagé), SVLight
  ouvrait ses fenêtres via `window/new`, qui réutilise le même dossier : toutes
  les fenêtres affichaient « SVLight · repo1 » (même projet répété, constaté
  dans `windows.csv`). VS Code (`--new-window`) ouvrait un projet distinct par
  fenêtre (repo1..repo5). Les lignes « profil partagé » des rapports ne sont
  donc pas une comparaison multi-projets à charge strictement identique ; la
  synthèse proposée pour le README (`docs/bench/synthese-readme.md`) le précise
  et ne tire aucune conclusion multi-projets de ces lignes. La base « charge
  identique » reste le scénario B en profils isolés (projet distinct par fenêtre
  des deux côtés).
- **Résidu de 1 PID dans metriques-contre.csv (BS-w5, VS Code)** : vérifié dans
  les données existantes, aucune mesure modifiée. Il s'agit du PID racine tracé
  49016 du passage `BSw5-vscode-p5` (l'instance principale), relevé une seule
  fois dans `residual.csv` à 19:58:27 pendant sa propre terminaison (Kill en
  cours, nom « ? » car déjà sorti de la carte WMI), puis absent de l'échantillon
  final : `passage.json` indique `residualProcesses: 0` et `residual.csv` ne
  contient plus aucune ligne ensuite. Ce n'est donc pas un processus orphelin :
  c'est un artefact d'échantillonnage pendant la fermeture, le compteur
  `residualPids` de metriques.csv comptant les PID distincts vus à un instant
  quelconque de la fenêtre résiduelle. Aucun processus hors banc n'a été touché.

## Explications demandées (FIL-1)

- **217 % de CPU à 5 fenêtres VS Code** : c'était la médiane sur la fenêtre de
  « stabilisation » d'une campagne à 25 s, qui contenait encore la rafale de
  démarrage des 5 instances (jusqu'à 1303 % d'un cœur, soit ~13 cœurs, mesuré
  dans `Bw5-vscode-p1/totals.csv`, puis retour à 0). Avec 45 s de
  stabilisation (campagne 6 paires), le CPU médian résiduel est de 7,8 %
  (1 fenêtre) à 54,9 % (5 fenêtres) d'un cœur pour VS Code, contre 0,0-2,1 %
  pour SVLight. Le 217 % était donc un artefact de rafale de démarrage, pas un
  régime soutenu ; les deux campagnes publient leurs propres chiffres.
- **Variations du nombre de terminaux détectés** : la colonne « term. (arbre) »
  compte les PID distincts de noms shell (node/powershell/pwsh/cmd) vus dans
  l'arbre pendant tout le passage. Côté SVLight, SIM t10 = exactement 10
  powershell distincts (un par terminal) ; des processus transitoires
  (cmd.exe, node.exe du lancement de sim-traffic) peuvent s'ajouter (+1 à +2).
  Côté VS Code, le pilotage clavier CDP a ouvert les panneaux mais aucun shell
  n'apparaît dans l'arbre (0), et des cmd.exe transitoires de VS Code peuvent
  gonfler le compte ponctuellement (50 sur un passage B-w3) : l'indicateur est
  donc bruyant pour VS Code, d'où le verdict « non comparable » sur SIM.
- **WorkingSet64 vs WorkingSetPrivate** : vérifié dans `lib.ps1` —
  `WsPrivate` ne provient que du compteur `WorkingSetPrivate` ; si le compteur
  est indisponible, la cellule est vide avec `ws_source=indisponible` et
  `WorkingSet64` n'est jamais substitué (métriques différentes : le working set
  total inclut les pages partagées). Toutes les lignes des campagnes
  raw-6paires/raw-contre ont `ws_source=perf`.

## Précision de la référence binaire

Le binaire mesuré (`aafcfb8d…`, 16 414 720 octets, 13/12 14:44) a été construit
juste après le commit `594439a` (14:41) ; l'arbre de travail contenait déjà
les modifications des autres lots à ce moment, mais le binaire ne les embarque
pas. Pour une référence 100 % propre : `git worktree add` à `594439a` puis
`npm run desktop:build` dans ce worktree.
