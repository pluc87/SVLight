# Protocole du banc de comparaison SVLight × VS Code (Windows)

Rédigé et figé **avant le premier résultat**, conformément au chantier 4.2 du
[plan de stabilisation](../plan-beta-windows.md#4-comparaison-avec-vs-code).
Toute modification ultérieure de ce protocole sera datée et justifiée dans
`docs/bench/limites.md`.

Périmètre : ce banc ne crée et ne modifie que des fichiers dans `tools/bench/`
et `docs/bench/`. Il ne ferme aucune fenêtre préexistante, ne touche à aucun
profil utilisateur réel, et ne lance aucun appel à un modèle payant.

## 1. Références figées

- Commit de référence SVLight : `594439aaf0110c3b8d7b6e96014b09dd4523d194`
  (branche `main`, 13/12/2026), enregistré avec le SHA-256 du binaire
  `src-tauri/target/release/svlight.exe` dans `docs/bench/reference.json`
  (généré par `tools/bench/freeze-reference.ps1`). Toute optimisation ultérieure
  est mesurée contre cette référence.
- VS Code : version installée par utilisateur, relevée dans
  `docs/bench/configuration.md` (sans lancer l'application : lecture de
  `resources/app/product.json`).
- WebView2 : version du runtime EdgeWebView présente sur la machine.

## 2. Machine et environnement

- Même PC, même mode d'alimentation, mêmes réglages d'affichage pour toutes les
  mesures d'une campagne. La fiche de configuration est figée dans
  `docs/bench/configuration.md` au début de chaque campagne.
- Profils d'essai indépendants et temporaires : chaque passage crée ses
  propres répertoires sous `%TEMP%\svlight-bench-*` (profil SVLight via
  `VSLIGHT_DATA_DIR`, profil VS Code via `--user-data-dir`/`--extensions-dir`,
  profil Codex via `CODEX_HOME`), supprimés en fin de passage.
- Dépôts d'essai synthétiques générés par `tools/bench/fixtures.ps1`
  (contenu déterministe, graine enregistrée), un dépôt par fenêtre.
- Marqueur de confiance pré-posé dans le profil temporaire
  (`trusted-workspaces/<sha256 du chemin>`) pour permettre les routes
  privilégiées sans boîte de dialogue ; aucun dossier réel n'est marqué.

## 3. Ce qui est mesuré

Échantillonnage à **1 Hz** pendant toute la durée d'un passage :

| Mesure | Source | Unité |
| --- | --- | --- |
| Arbre de processus | `Win32_Process` (ParentProcessId), parcouru depuis la racine lancée par le banc | chaque PID compté **une seule fois**, attribué à la racine qui l'a engendré |
| Mémoire privée engagée | `Win32_PerfFormattedData_PerfProc_Process.PrivateBytes` (repli `PrivateMemorySize64`) | octets |
| Mémoire privée résidente | `Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate` (repli `WorkingSet64`) | octets |
| CPU | delta de `Process.TotalProcessorTime` entre deux échantillons | % d'un cœur, et % de tous les cœurs |
| Fenêtres réellement ouvertes | `MainWindowHandle != 0` par processus de l'arbre | nombre de fenêtres avec titre |
| Conversations réellement actives | état du pilote (`tools/bench/drive-svlight.mjs`) + processus `sim-codex` vivants dans l'arbre | nombre de fils ouverts, tours exécutés |
| Démarrage | `StartTime` du processus racine → première fenêtre avec titre ; pour SVLight aussi → page DevTools prête | ms |

La mémoire GPU n'est pas additionnée à la mémoire physique. Les processus
partagés (un seul processus parent pour plusieurs fenêtres) sont comptés une
fois dans l'arbre de leur racine.

## 4. Scénarios

| Série | Charge | Disponibilité |
| --- | --- | --- |
| A — démarrage | 1 fenêtre, 1 dépôt, profil neuf puis profil réchauffé | les deux apps |
| B — fenêtres | 1, 3 puis 5 instances isolées sur dépôts distincts | les deux apps |
| C — conversations | 1 fenêtre, 1, 5 puis 10 conversations Codex | SVLight (simulateur) ; VS Code **non comparable** sans compte agent |
| D — répartition | 5 fenêtres × 2 conversations vs 1 fenêtre × 10 conversations | SVLight ; VS Code non comparable |
| SIM — charge simulée | 1 fenêtre, 1, 5 puis 10 terminaux exécutant `sim-traffic.mjs` | les deux apps si le pilotage aboutit, sinon marqué non comparable |
| F — démantèlement | arrêt des agents, fermeture des fenêtres lancées par le banc, relevé à +1 min | toutes les séries (contrôle des orphelins) |

Règles de déclaration :

- **Charge simulée** (série SIM, simulateur déterministe) et **charge réelle**
  (série C/D : vraies conversations SVLight avec la CLI simulée `sim-codex.mjs`
  branchée via `VSLIGHT_CODEX`, tours réellement exécutés) sont rapportées
  séparément. Un scénario dont une app ne peut pas porter la charge est
  déclaré **non comparable** avec le motif, jamais ignoré.
- Dix onglets ouverts ne sont jamais assimilés à dix tours actifs : le banc
  compte séparément conversations ouvertes et tours terminés (journal du
  simulateur).
- La charge réelle avec un vrai modèle (même modèle, même tâche, même budget)
  n'est **pas** exécutée dans cette campagne : aucun appel payant autorisé.
  Le protocole pour cette série reste défini (mêmes fichiers, mêmes profils,
  budget et durée fixés avant lancement) et reste en attente.

## 5. Déroulement d'une campagne

- Alternance de l'ordre SVLight → VS Code et VS Code → SVLight : **6 paires
  de passages par scénario** pour la campagne complète ; la première campagne
  (résultats préliminaires) peut utiliser moins de paires, ce qui est indiqué
  dans le rapport.
- Au moins 6 paires par scénario, écarts et échecs conservés avec leur motif.
- Stabilisation : valeurs relevées à 30 s et 120 s quand la durée le permet ;
  médiane et étendue entre passages ; 95e percentile des interactions quand
  elles sont mesurables.
- Gain relatif calculé **uniquement sur les paires comparables**. Si l'écart
  entre apps est du même ordre que la variabilité des passages (étendue d'une
  app ≥ écart des médianes), le scénario est publié « résultat non concluant ».
- Toute consommation supérieure de SVLight reste publiée telle quelle.

## 6. Sécurité et garanties

- Le banc ne tue que les PID qu'il a lancés, vérifiés par `StartTime`
  (`Stop-TrackedProcess` dans `tools/bench/lib.ps1`). Les PID des applications
  présentes avant le passage sont relevés avant et vérifiés après.
- Aucun processus orphelin ne doit rester après le démantèlement (série F) :
  l'arbre complet est re-parcouru après fermeture.
- Aucun appel réseau vers un modèle payant ; le simulateur tourne en local.
- Les essais courts tournent dans des environnements temporaires supprimés en
  fin de passage.

## 8. Addendum du 13/12/2026 (contre-épreuve, demande FIL-1)

- Nouveau scénario **BS** : profil temporaire **partagé** entre les fenêtres
  d'une même application — SVLight : une instance, fenêtres ajoutées par la
  route `window/new` ; VS Code : un seul `--user-data-dir`, fenêtres ajoutées
  par `--new-window`. Les processus partagés de l'instance sont comptés une
  fois dans l'arbre de la racine.
- Le nombre de fenêtres est compté par `EnumWindows` (chaque hwnd visible
  dont le PID appartient à l'arbre), pas par `MainWindowHandle` qui ne voit
  qu'une fenêtre par processus.
- `WorkingSetPrivate` (résidente privée) provient uniquement du compteur de
  performance ; s'il est indisponible, la valeur est nulle et `ws_source`
  vaut `indisponible`. `WorkingSet64` (working set total, partagée comprise)
  ne remplace jamais `WorkingSetPrivate`.
- Campagne « 6 paires » : scénarios B à 1, 3 et 5 fenêtres × les deux apps ×
  6 paires AB/BA, résultats dans `docs/bench/resultats/raw-6paires/` (séparés
  de la première campagne `raw/`). Contre-épreuve BS à 1, 3 et 5 fenêtres × les
  deux apps dans `docs/bench/resultats/raw-contre/`.
- Asymétrie documentée du scénario BS : fenêtres SVLight = même projet répété
  (`window/new` réutilise le dossier), fenêtres VS Code = projets distincts
  (`--new-window`). Les lignes BS ne servent pas de base « multi-projets à
  charge identique » ; seul le scénario B en profils isolés l'est.
- Le rapport distingue mémoire privée résidente, mémoire privée engagée et
  coûts marginaux (par fenêtre, par conversation).
- Addendum 13/12 (mesure) : la fréquence d'échantillonnage visée de 1 Hz n'est
  pas atteinte (0,15-1,04 Hz constatés, trou max 13 s) ; la fréquence effective,
  la couverture temporelle et les statistiques de la fenêtre de stabilisation
  sont donc toujours calculées sur les horodatages réels
  (`tools/bench/analyse-temporelle.mjs`, `docs/bench/resultats/analyse-temporelle.md`).

## 7. Livrables

- Protocole (ce document), scripts (`tools/bench/`), fiche de configuration et
  référence figée, données brutes anonymisées (CSV), tableaux par scénario
  (Markdown + CSV) dans `docs/bench/resultats/`, limites dans
  `docs/bench/limites.md`.
