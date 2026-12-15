# SVLight

[Installer SVLight 0.4.5 pour Windows x64](https://github.com/pluc87/SVLight/releases/download/v0.4.5/SVLight-0.4.5-windows-x64-setup.exe) · [Versions et nouveautés](https://github.com/pluc87/SVLight/releases)

**Un éditeur Windows pour coordonner plusieurs agents et relire le code qu’ils produisent.**

Vous confiez le correctif à Codex, les tests à Mistral Vibe et la revue à Claude Code. Chaque conversation a son onglet, à côté du code. Une fois les fils liés, Codex peut transmettre son diagnostic directement à Vibe. Les questions à trancher arrivent dans **Décisions**. Depuis la revue de Claude, un clic suffit pour ouvrir le bloc du diff cité.

[Essayer la démo](#essayer-svlight) · [Fils liés](#fils-liés) · [Revue Git](#revue-git) · [Agents compatibles](#agents-compatibles) · [Mémoire](#mémoire) · [Licence AGPL](LICENSE)

![SVLight affiche la ligne qui supprime le décalage horaire. À droite, Codex montre les deux instants UTC qui correspondent à 02 h 30 à Paris.](docs/screenshots/editor-codex.png)

*Le 25 octobre 2026 à Paris, il est 02 h 30 deux fois. Dans ce planning, la seconde réservation écrase la première. Vous pouvez [rejouer cet exemple](#essayer-svlight) en local. La pull request et les réponses des agents sont simulées.*

## Pourquoi l’essayer si vous utilisez déjà VS Code ?

L’idée de départ était de pouvoir ouvrir cinq dépôts sans démarrer cinq fois les mêmes services. En laissant plusieurs agents travailler en parallèle, on a aussi voulu pouvoir revenir quelques heures plus tard et voir qui attend quoi, ce qui a changé et ce qui reste à relire.

- **Par fenêtre**, vous choisissez le profil et les agents à démarrer ou à arrêter. Plusieurs fils du même agent peuvent travailler en parallèle. Masquer le panneau libère de la place sans interrompre les tâches.
- **Dans chaque groupe**, le journal indique à qui le coordinateur a confié un travail, si le message est encore en file et si une réponse est arrivée. Vous pouvez déplier un échange pour le lire en entier.
- **Par pull request**, vous marquez la version que vous avez relue. Au passage suivant, SVLight montre les blocs qui ont changé depuis, même si leur numéro de ligne a bougé.

Vous retrouverez l’explorateur, les onglets, le terminal et les raccourcis courants de VS Code. **SVLight ne charge pas les extensions VS Code.** Si vous dépendez d’une extension métier, vous pouvez garder votre environnement habituel et essayer SVLight sur une revue de PR.

## Fils liés

Dans le planning de l’exemple, l’import coupe la date après les minutes. Les deux réservations ont alors la même clé, `2026-10-25T02:30`. Vous hésitez encore à modifier le format d’export utilisé par vos clients. Pour avancer sur l’import pendant ce temps, donnez un périmètre précis au groupe.

> Conserver les deux réservations de 02 h 30 à l’import. Ajouter un test qui reproduit la perte de données. Garder le format d’export actuel jusqu’à ma décision.

1. Ouvrez deux conversations dans le même dossier et le même profil. Cliquez sur l’icône de chaîne **Fils liés**, nommez le groupe et renseignez son **Objectif commun**.
2. Dans **Fils**, cliquez sur **Lier le fil affiché** et ajoutez l’autre conversation. SVLight envoie à chacun l’objectif, la liste des participants et les consignes pour échanger.
3. Désignez le **coordinateur**. Il peut transmettre un diagnostic, attribuer une tâche à un fil existant ou demander l’ouverture d’un nouvel onglet Codex, Vibe ou ZCode. Vous pouvez écrire directement dans cet onglet.
4. Dans **Décisions**, approuvez la tâche de test ou répondez à la question sur l’export avec `Ctrl+Entrée`. SVLight renvoie la réponse avec la question d’origine. Le coordinateur peut actualiser ou retirer une question devenue obsolète.

| Le relecteur repère un oubli | Le coordinateur propose un test |
| --- | --- |
| ![Claude Code vérifie le plan toutes les six heures et suggère de réimporter le même CSV.](docs/screenshots/mission-reviewer.png) | ![Le panneau Décisions sépare la tâche proposée à FIL-2 et la question du format d’export.](docs/screenshots/decisions.png) |

### Qui peut lancer quoi ?

Quand une décision attend ta réponse, clique sur **Décisions** dans la barre d’état, même si le panneau des agents est masqué. Le compteur reprend celui de **Fils liés** pour le dossier et le profil actifs. Il inclut les questions sans réponse, les demandes de fermeture et les tâches à valider. Le sélecteur affiche le nombre de décisions par groupe.

Les questions apparaissent avant les demandes de fermeture, avec les huit premiers caractères de leur identifiant. **Vider** efface l’historique des décisions traitées après confirmation et conserve les demandes en attente.

Si un agent colle `RELAIS FIL-1:` à la fin d’une phrase et termine son message par `FIN RELAIS`, SVLight peut proposer un aperçu. Vérifiez le contenu et le destinataire avant de cliquer sur **Envoyer à FIL-1**. La récupération bloque un message identique déjà présent pour cette paire dans la file ou le journal conservé. Consultez **Fils liés → Journal** pour vérifier la remise.

Dans un groupe coordonné, les questions ordinaires des agents vont au coordinateur. Il regroupe les arbitrages et transmet tes réponses aux fils concernés. Un agent peut exceptionnellement demander une **Confirmation personnelle** avec `LUC! sujet:` pour une action lourde qui exige ton accord explicite. Ta réponse revient directement à cet agent. Sans coordinateur, chaque agent peut te poser ses questions dans **Décisions**.

Une demande de fermeture indique le fil visé et l’auteur de la proposition. **Délier uniquement** retire du groupe un fil principal ou absent de la fenêtre sans arrêter le service ni fermer un autre onglet. **Fermer et délier le fil** reste disponible pour un onglet secondaire local libre.

Dans **Fils liés → Fils**, réglez le plafond du groupe de 1 à 500 relais par paire et par heure (60 par défaut, les deux sens confondus). Le compteur démarre au premier envoi de la paire. Les parties numérotées d’un rapport sont des messages distincts. Un troisième texte identique dans le même sens en dix minutes, détecté dans le journal récent, attend votre décision. **Relais retenus** ouvre le journal. Dépliez le message pour l’autoriser une fois ou l’annuler. Les autres messages peuvent continuer à circuler.

Un **relais** transmet une information. Pour demander à Vibe d’écrire le test, le coordinateur lui attribue une **tâche**. Par défaut, vous validez cette attribution. Si Vibe est occupé, le message attend la fin de son tour. En cas d’échec, vous pouvez le remettre en file depuis le **Journal**.

« Relais demandé vers » indique que la réponse contient une demande de transmission. Vérifiez la remise dans le **Journal** à la ligne du destinataire. Une réponse à une tâche peut être terminée alors que son relais a échoué. Un relais accepte jusqu’à 64 000 octets après encodage JSON UTF-8. Pour un rapport plus long, enregistrez-le dans le dossier partagé et relayez son chemin avec un résumé.

Avec **Tâches auto**, le coordinateur distribue les tâches aux fils du groupe sans attendre votre validation. Il peut aussi ouvrir automatiquement un premier fil de chaque type pris en charge. Les ouvertures suivantes demandent votre accord. Changer de coordinateur désactive cette option. À la fin du travail, le coordinateur peut proposer de **fermer et délier** un fil. Vous validez sa fermeture et gardez son historique.

Le **relecteur de mission** confronte le plan à l’objectif, aux derniers commits et aux échanges récents. Par exemple, il peut relever que le test couvre le changement d’heure mais oublie le cas où le même fichier est importé deux fois. Il peut aussi conclure qu’il n’y a rien à lancer.

Pour l’activer, donnez-lui un mandat et choisissez son agent, son modèle et son effort de raisonnement. Tant que le projet reste ouvert et le groupe actif, il intervient toutes les six heures par défaut. Vous pouvez régler l’intervalle de 1 à 168 heures ou cliquer sur **Relire maintenant**.

En mode **Conseil**, vous décidez de transmettre son avis. En **Relance automatique**, l’avis arrive directement au coordinateur. Les tâches proposées en réponse passent toujours par **Décisions**, même avec **Tâches auto**.

### Si une conversation s’interrompt

Le **Journal** conserve le destinataire et la consigne. Si l’envoi n’avait pas commencé, SVLight reprend le message au redémarrage. Si l’agent a pu le recevoir, **Remise à vérifier** vous invite à ouvrir le fil avant de décider d’un renvoi. L’historique de Codex peut confirmer la tentative exacte. Pour les autres outils, la vérification reste manuelle si l’accusé a été perdu.

Vous pouvez masquer le panneau avec **Ctrl+Alt+B**. Le bouton de réouverture indique le nombre de conversations actives et signale les autorisations en attente. Dans un panneau étroit, le sélecteur place ces demandes en tête. Fermer un onglet secondaire laisse les autres conversations ouvertes. La fermeture isolée du fil principal reste indisponible.

## Revue Git

Dans **Git → Revue Git…**, choisissez un commit ou une pull request. La **Vue d’ensemble** donne la liste des changements par thème. La **Revue guidée** ouvre un fichier à la fois, des contrats et de la configuration jusqu’aux tests et à la documentation. **Diff complet** rassemble les modifications dans une même vue.

![Revue guidée de la PR de démonstration. La synthèse de Claude Code renvoie au bloc où Date.parse remplace la date tronquée.](docs/screenshots/revue-git.png)

Le test compte les réservations. Il passerait aussi si elles s’affichaient dans le mauvais ordre. Voici une question à noter sous le bloc concerné.

> Si on inverse les deux lignes du CSV, le créneau de 00 h 30 UTC s’affiche-t-il toujours avant celui de 01 h 30 UTC ?

- **Annoter le changement.** Cliquez sur **Commenter le diff**. La note reste sous le bloc pendant la session, hors du fichier source. Pour la conserver ou la partager, utilisez **Exporter en Markdown**.
- **Demander un second avis.** Dans **Synthèses IA → Nouvelle analyse…**, choisissez un autre agent, un angle de relecture et éventuellement un skill. **Comparer deux analyses** distingue les désaccords, les constats communs et les points relevés par un seul agent. **Voir le bloc** ouvre le passage cité.
- **Revenir après une correction.** Dans **Depuis la dernière revue**, cliquez sur **Marquer cette version comme relue**. À la réouverture de la PR, retrouvez les blocs modifiés et les fichiers ajoutés ou retirés du diff. Les synthèses sont conservées localement par profil, version du diff et niveau de détail.

Les revues de PR utilisent la commande `gh` connectée à GitHub et le dépôt configuré sur `origin`. Sur un gros changement, l’agent reçoit une sélection d’extraits, y compris en mode **Diff complet**.

### Avant même le commit

**Git → Revue** montre les modifications observées pendant un tour d’agent. Vous pouvez accepter ou annuler les changements par fichier ou par bloc. Si deux agents écrivent au même endroit, la période d’observation ne suffit pas à identifier l’auteur. Pour séparer leurs modifications, utilisez **Worktrees → Lancer dans un worktree**.

Avec plusieurs dépôts sous le même dossier, le sélecteur Git change l’arborescence et le dépôt à examiner. Pour indexer un bloc, générer un message à partir des changements indexés, changer de branche, faire un pull ou un push, ouvrez le dépôt concerné comme dossier de travail.

## Essayer SVLight

La démo permet de relire le correctif des captures **sans compte IA ni connexion à GitHub** une fois SVLight compilé.

### Compiler sous Windows

Prévoyez Git, WebView2, Node.js 22.12 ou plus récent, Rust pour MSVC et les outils de compilation Visual Studio C++. Téléchargez les sources de la branche qui contient ce README, puis ouvrez PowerShell à la racine du dépôt.

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run desktop:build
```

### Rejouer le bug du planning

Le [script de démonstration](docs/demo-planning.mjs) crée un dépôt Git dans un nouveau dossier temporaire, avec deux commits locaux. Le premier contient le bug. Le second apporte le correctif et un test.

```powershell
$planning = node .\docs\demo-planning.mjs
& .\src-tauri\target\release\svlight.exe $planning
```

1. En **mode restreint**, ouvrez `octobre.csv`. Les deux lignes ne diffèrent que par leur décalage horaire.
2. Cliquez sur **Faire confiance au dossier…** pour activer Git, le terminal et les agents. Dans **Git → Revue Git…**, sélectionnez le commit **Conserver les deux créneaux de 02 h 30** puis **Voir dans l’éditeur**.
3. Ouvrez `creneaux.js` puis `creneaux.test.js` dans la revue. Dans le terminal intégré, lancez `node --test`. Le test passe. Pour prolonger l’exercice, ajoutez un test qui inverse les deux lignes et vérifie l’ordre des réservations.

Pour travailler sur votre propre dépôt, ouvrez son dossier avec `Ctrl+K` puis `Ctrl+O`. Vous pouvez aussi lancer `svlight.exe` en lui passant le chemin du projet.

### Demander une première analyse

Dans **Compte et profil**, sélectionnez votre outil et vérifiez sa version. **Installation officielle…** vous guide si la commande manque. Cliquez sur le logo de l’agent puis sur **▶**. Dans le projet de démonstration, essayez cette demande.

> Retrouve le test qui couvre la fonction `importer` de `creneaux.js`. Cite le fichier de test et la ligne, puis donne-moi un cas où le test passerait malgré un résultat incorrect. Ne modifie rien.

## Agents compatibles

SVLight utilise vos outils en ligne de commande, avec leurs comptes et abonnements. Le contenu envoyé à un agent peut être transmis au fournisseur du modèle. Les cinq outils disposent d’un chat. Les synthèses de revue Git et la relecture de mission sont disponibles avec Codex, Claude Code, Mistral Vibe et OpenCode.

| Agent | Installation et connexion |
| --- | --- |
| Codex | SVLight cherche `codex`, puis le binaire fourni par l’extension VS Code. Le chat propose le modèle, l’intensité, la compaction et les autorisations, dont Smart Allow. |
| Claude Code | Installez Claude Code et Node.js 22 ou supérieur avec npm. Si l’adaptateur Claude ACP manque, SVLight propose de l’installer au premier démarrage de Claude dans un dossier de confiance. Les analyses de diff utilisent la commande `claude`. |
| Mistral Vibe | Le chat utilise `vibe-acp` et ouvre le navigateur si l’adaptateur propose cette connexion. Les analyses de diff utilisent `vibe`. |
| OpenCode | La commande `opencode` donne accès au chat graphique et au terminal dédié. |
| ZCode | La connexion de `zcode` à Z.ai passe par le navigateur. Le brouillon reste disponible en cas de reconnexion. |

**Compte et profil** signale les nouvelles versions et propose **Mettre à jour** quand le canal d’installation est reconnu. Pour indiquer un exécutable hors du dossier de travail, utilisez `VSLIGHT_CODEX`, `VSLIGHT_CLAUDE_ACP`, `VSLIGHT_VIBE_ACP`, `VSLIGHT_OPENCODE` ou `VSLIGHT_ZCODE`.

## Dans l’éditeur

| Pour… | Geste |
| --- | --- |
| Trouver un fichier ou une commande | `Ctrl+P` ouvre la recherche de fichiers, `Ctrl+Maj+P` la palette de commandes et `Ctrl+Maj+F` la recherche dans le projet. |
| Faire de la place au code | `Ctrl+Alt+B` masque les agents sans arrêter leurs processus. Vous pouvez aussi afficher deux fichiers ou deux agents côte à côte. |
| Poser une question sur du code | Sélectionnez un passage et ouvrez les actions IA avec `Ctrl+.`. Chaque question a son onglet et accepte des précisions. |
| Échanger avec un agent | `Entrée` envoie, `Maj+Entrée` ajoute une ligne. Joignez une image si le modèle le permet, envoyez une sélection du terminal à l’agent ou collez une commande du chat dans PowerShell. |
| Lire une note ou un notebook | `Ctrl+Maj+V` affiche l’aperçu Markdown avec les tableaux et les diagrammes Mermaid. Les notebooks Jupyter s’éditent, s’exécutent et se comparent cellule par cellule. |

Quand un agent modifie un fichier ouvert, SVLight le recharge si votre copie est intacte. Si vous avez aussi des modifications, vous pouvez comparer les deux versions avant d’enregistrer.

Pour les diagnostics et la navigation, installez le serveur de langage du projet et activez **LSP**. Pour exécuter des cellules avec Python 3.11 ou plus récent, installez `jupyter_client` et `ipykernel` dans l’environnement choisi. Dans un dossier de confiance, vous pouvez sélectionner le `.venv` du projet.

## Mémoire

Le cœur de SVLight utilise Rust et Tauri 2. Les onglets d’une fenêtre partagent une seule WebView2. L’éditeur CodeMirror et le terminal xterm.js se chargent à la demande. Une fenêtre accepte jusqu’à **dix sessions d’agents actives**. Les autres fenêtres ont leur propre limite.

SVLight sauvegarde les identifiants des fils ouverts par dossier et par profil, à chaque changement, toutes les quinze secondes et à la fermeture. À la réouverture, la reprise des messages dépend de l’historique disponible auprès de chaque outil.

Dans **Compte et profil → Au démarrage**, deux réglages indépendants proposent **Oui**, **Non** et **Sur demande**. Le premier concerne les autres dépôts de confiance de la session précédente. Le dernier dossier ou celui demandé au lancement reste ouvert. Le second contrôle la reprise des agents et de leurs fils dans chaque fenêtre. Les deux valeurs par défaut sont **Oui**. Refuser la reprise conserve les fils sauvegardés.

Dans **Compte et profil**, **Langue de l’interface** règle les menus et **Langue des agents** règle les consignes générées et la langue de réponse demandée aux agents. Les deux proposent Français, English, Deutsch et Español. Par défaut, les agents suivent la langue de l’interface. Les messages saisis, le code et les extraits cités sont transmis tels quels.

Dans l’explorateur, faites un clic droit sur un fichier pour le copier ou le couper, puis choisissez **Coller** sur le dossier de destination ou sur le fond de l’explorateur. Ce presse-papiers reste interne au dossier de travail. **Dupliquer le fichier** permet de choisir un autre nom. Le menu propose aussi l’aperçu Markdown, l’historique local et, en dossier de confiance, l’ouverture dans une application externe.

Dans un groupe, le coordinateur peut proposer un nouveau fil avec `COULOIR CLAUDE:`, `COULOIR OPENCODE:`, `COULOIR CODEX:`, `COULOIR VIBE:` ou `COULOIR ZCODE:` suivi de la tâche sur la même ligne. Avec **Tâches auto**, le premier couloir de chaque type peut s’ouvrir automatiquement. Les suivants passent par **Décisions**. Sans cette option, chaque ouverture demande confirmation. Les autorisations d’exécution restent propres aux agents. Claude utilise Auto si disponible, sinon le mode manuel. OpenCode conserve les autorisations de son profil.

Répondre à une question sur la composition du groupe ne crée aucun onglet. Le coordinateur doit proposer chaque ouverture. Il reçoit la liste des participants liés et celle des ouvertures en attente. La file accepte neuf demandes simultanées. Vérifiez dans **Fils liés → Fils** quels agents ont effectivement rejoint le groupe.

Le coordinateur peut préciser l’intensité du raisonnement à l’ouverture, par exemple `COULOIR CLAUDE high: Relire le module de reprise`. Les niveaux reconnus sont `low`, `medium`, `high`, `xhigh` et `max`. Sans indication, le réglage de l’agent est conservé. Si le modèle ne propose pas le niveau demandé, SVLight suspend l’envoi et affiche l’erreur dans **Décisions**.

Dans les réponses des agents, **↗** ou le clic droit **Ouvrir hors de SVLight** ouvre le fichier avec son application Windows après confirmation du chemin. Un exécutable peut lancer un programme. Cette commande nécessite un dossier de confiance. Lorsqu’une autre fenêtre détient l’écriture d’un fil Codex, la mention **Lecture seule** apparaît près du message à rédiger. Fermez le fil dans l’autre fenêtre avant de réessayer l’envoi.

Un relevé du 27 novembre 2026 donne **264,1 Mio** de mémoire privée résidente en médiane sur six lancements Windows, de 253,4 à 293,1 Mio. La mesure inclut SVLight et ses processus WebView2 huit secondes après l’ouverture d’un dépôt, avec un profil neuf, en mode restreint, terminal replié et agents arrêtés. Nous n’avons pas de mesure comparable de VS Code avec les mêmes fichiers et les mêmes agents actifs.

### Combien coûtent plusieurs projets ouverts ?

À cinq projets ouverts sur la machine de test, SVLight a engagé **1,02 Gio** de mémoire privée, contre **6,34 Gio** pour VS Code. Ce chiffre mesure la mémoire que Windows s’engage à fournir aux processus. La quantité présente en RAM à un instant donné peut être inférieure.

| Un projet distinct et un profil neuf par fenêtre | SVLight | VS Code 1.150.0 |
|---|---:|---:|
| 1 fenêtre | 209 Mio | 1 246 Mio |
| 3 fenêtres | 629 Mio | 3 836 Mio |
| 5 fenêtres | 1 047 Mio | 6 488 Mio |

Ces médianes proviennent de six passages par éditeur, dans un ordre alterné, sur Windows 11 avec des dépôts synthétiques et sans agent actif. Les mesures datent du 13 décembre 2026 et portent sur la référence `594439a`. À trois fenêtres, un passage de VS Code a atteint 10 574 Mio. Nous l’avons conservé. La campagne avec profil partagé ouvrait le même dépôt plusieurs fois dans SVLight et des dépôts distincts dans VS Code. Elle ne permet pas de comparer l’usage multiprojet.

[Consulter les relevés et la dispersion](docs/bench/synthese-readme.md) · [Lire le protocole](docs/bench/protocole.md) · [Voir les limites](docs/bench/limites.md)

## Installer et mettre à jour

Le [paquet Windows x64](docs/distribution/windows.md) s’installe pour l’utilisateur courant. Le menu Démarrer ouvre SVLight et le raccourci Bureau est facultatif. La désinstallation conserve les profils. Les builds portables et les paquets d’essai non signés se mettent à jour manuellement.

Dans **Compte et profil → Recherche des mises à jour**, choisissez **Automatique**, **Me demander** ou **Manuel**. Le bouton **Rechercher les mises à jour** permet une vérification immédiate. Lancez l’édition installée par son raccourci et ouvrez un dossier de confiance. **Installer à la fermeture** attend que vous fermiez vos fenêtres. **Plus tard** masque la proposition pour cette version. Les CLI des agents se mettent à jour séparément. Les [mises à jour signées](docs/distribution/updates.md) proviennent de [GitHub Releases](https://github.com/pluc87/SVLight/releases/latest). Le premier installateur ne porte pas de signature Authenticode et peut déclencher un avertissement SmartScreen.

## Licence

SVLight est distribué sous [GNU AGPL v3 ou ultérieure](LICENSE). Les outils tiers, leurs logos et leurs dépendances conservent leurs licences respectives.
