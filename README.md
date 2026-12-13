# SVLight

**Un éditeur Windows pour les projets où plusieurs agents écrivent du code et où vous devez relire leurs changements.**

Si vous utilisez déjà VS Code pour faire travailler plusieurs agents sur un même dépôt, SVLight rassemble le suivi de leurs fils et la revue de leurs changements dans la fenêtre du projet, à côté du code, de Git et du terminal. Les agents utilisent les CLI installées sur votre machine et leurs connexions habituelles.

## Ce que ça change dans une journée de travail

- **Plusieurs agents peuvent avancer dans le même projet.** Confiez l’implémentation à Codex et une relecture à Claude Code. Les deux fils restent accessibles pendant leurs tours. Vous pouvez les relier pour qu’un coordinateur répartisse les tâches et vous soumette les décisions qui bloquent la suite.
- **Un constat vous ramène au code.** Ouvrez une PR, cliquez sur le bloc cité dans une synthèse et voyez ce qui a changé depuis votre dernière revue. Si deux agents divergent, confrontez leurs analyses sur la même version du diff.
- **Chaque fenêtre démarre les agents dont elle a besoin.** Vous pouvez les arrêter individuellement, replier l’explorateur ou le chat pour faire de la place au code, puis retrouver les fils ouverts à la réouverture.

[**Télécharger pour Windows**](https://github.com/pluc87/SVLight/releases) · [Démarrer](#démarrer) · [Coordonner plusieurs agents](#coordonner-plusieurs-agents) · [Compiler depuis les sources](#compiler-depuis-les-sources) · [AGPL-3.0-or-later](LICENSE)

![Explorateur du dépôt planning, éditeur JavaScript et chat Codex avec une image jointe et un tableau](docs/screenshots/editor-codex.png)

## Démarrer

1. Téléchargez `svlight.exe` et `SHA256SUMS.txt` depuis une [version publiée](https://github.com/pluc87/SVLight/releases). Comparez l’empreinte obtenue avec `Get-FileHash .\svlight.exe -Algorithm SHA256`. Le binaire Windows est fourni sans signature.
2. Ouvrez un dossier depuis la barre d’activité. En **mode restreint**, vous pouvez lire, chercher et modifier les fichiers. Validez la confiance du dossier pour utiliser Git, ouvrir un terminal ou démarrer un agent.
3. Ouvrez **Compte et profil** pour trouver l’installation officielle de votre CLI. Sélectionnez son onglet et cliquez sur **▶**. Les CLI gardent leurs propres connexions et abonnements.
4. Si vous avez plusieurs projets ouverts, chaque fenêtre garde son dossier, son profil et ses agents. Au redémarrage, SVLight retrouve les fils ouverts des dossiers récents de confiance. Les identifiants sont sauvegardés sur disque par dossier et profil. SVLight vérifie cette sauvegarde toutes les quinze secondes et la met à jour à la fermeture.

## Travailler avec les agents

| Agent | Pour démarrer |
| --- | --- |
| **Codex** | Installez la CLI Codex. SVLight peut aussi utiliser le binaire fourni par l’extension VS Code. Choisissez le modèle, l’intensité et le mode d’autorisation dans le chat. |
| **Claude Code** | Installez l’adaptateur `claude-agent-acp`. Pour un build depuis les sources, `npm.cmd run claude:install` installe l’adaptateur épinglé par le projet. |
| **Mistral Vibe** | Installez `vibe-acp`. SVLight ouvre l’autorisation Mistral quand l’adaptateur propose la connexion navigateur. |
| **OpenCode** | Installez `opencode`. SVLight peut ouvrir sa conversation structurée ou le terminal dédié. |
| **ZCode** | Installez `zcode`. La connexion Z.ai passe par le navigateur et revient au même fil avec le brouillon si une reconnexion est nécessaire. |

Chaque agent peut avoir plusieurs fils dans la même fenêtre. Ouvrez un autre onglet pendant qu’un tour tourne, puis revenez quand vous le voulez. Double-cliquez sur un onglet pour le renommer. `Ctrl+Alt+B` masque le panneau des agents sans arrêter leurs processus. Vous pouvez aussi afficher deux agents côte à côte.

Dans le chat, `Entrée` envoie et `Maj+Entrée` ajoute une ligne. Les réponses affichent les tableaux Markdown, les liens vers les fichiers et les blocs de code. Les blocs se copient ou se collent dans le terminal. Avec un agent compatible, une image jointe s’affiche dans le message. Les actions d’éditeur peuvent également expliquer une sélection ou relire un passage avec un agent et un modèle configurés séparément.

**Compte et profil** affiche la version installée et signale les mises à jour disponibles. **Mettre à jour** apparaît quand SVLight reconnaît le canal d’installation. Les variables `VSLIGHT_CODEX`, `VSLIGHT_CLAUDE_ACP`, `VSLIGHT_VIBE_ACP`, `VSLIGHT_OPENCODE` et `VSLIGHT_ZCODE` permettent de désigner des exécutables hors du dossier de travail.

## Coordonner plusieurs agents

1. Dans **Fils liés**, créez un groupe et indiquez le résultat attendu, les dépôts concernés et les contraintes. Ajoutez vos conversations et désignez le **coordinateur**.
2. Le coordinateur découpe le travail et adresse les tâches aux couloirs. Le journal garde la trace des remises et des réponses. Les messages attendent quand le destinataire est déjà occupé.
3. **Décisions** rassemble ce qui requiert votre réponse. Une question peut être mise à jour ou retirée. Répondez depuis la carte avec `Ctrl+Entrée`. Pendant l’attente, le coordinateur peut proposer un travail indépendant dont les prérequis sont déjà remplis.
4. À la fin d’un lot, le coordinateur peut proposer **Fermer et délier**. La validation ferme l’onglet et retire le fil du groupe quand il n’a plus de travail ou de relais en attente. L’historique de la conversation est conservé.

### Faire relire le plan

Le **relecteur de mission** intervient à la fréquence que vous fixez, six heures par défaut. Donnez-lui un mandat, choisissez son agent, son modèle et son intensité. Il examine l’objectif, les travaux enregistrés, les questions ouvertes et les résultats disponibles. Il peut signaler une piste oubliée ou expliquer qu’il n’y a rien à lancer.

| Mode | Ce qui se passe |
| --- | --- |
| **Conseil** | L’avis reste dans le panneau. Vous choisissez de le transmettre au coordinateur. |
| **Relance automatique** | À chaque échéance, SVLight transmet l’avis au coordinateur. Les tâches qui en résultent sont proposées dans **Décisions**. |

Le coordinateur garde la responsabilité du plan et de l’affectation des tâches. Le relecteur prépare l’analyse et s’arrête après son compte rendu. Par exemple, il peut relever qu’un test sur le passage à l’heure d’hiver peut avancer pendant que vous arbitrez le format d’export. **Relire maintenant** déclenche une revue hors calendrier.

![Fils liés avec un coordinateur Codex et une relecture Claude Code configurée toutes les six heures](docs/screenshots/mission-reviewer.png)

*Les captures utilisent un projet et des conversations de démonstration.*

## Relire le code et gérer Git

- **Travailler dans un dossier multi-dépôts.** Le sélecteur Git repère les dépôts sous le dossier ouvert. Choisissez-en un pour afficher son arborescence et parcourir ses commits ou ses PR.
- **Examiner une version.** Ouvrez **Revue Git** et choisissez un commit ou une PR. Le diff propose trois niveaux de lecture. Sur une PR, **Marquer cette version comme relue** enregistre un point de comparaison. À la prochaine ouverture, vous voyez les fichiers entrés ou sortis du diff et les blocs révisés.
- **Faire une deuxième lecture.** Choisissez un autre agent, un angle de relecture et éventuellement un skill de la bibliothèque. Les synthèses restent disponibles par profil, version du diff et niveau de détail. Les constats peuvent ouvrir directement le bloc cité. **Comparer deux analyses** distingue les désaccords explicites, les points communs et les points relevés par un seul agent.
- **Préparer et intégrer une modification.** Pour le dépôt ouvert comme dossier de travail, le panneau Git affiche l’index et le diff de travail. Vous pouvez indexer un fichier ou un bloc, committer, changer de branche, faire un pull ou un push. Ouvrez un sous-dépôt dans sa propre fenêtre pour y effectuer ces opérations. Les worktrees permettent d’isoler des lots en parallèle.
- **Annoter sans modifier le code.** Ajoutez une note sur une ligne ou sur un bloc du diff, posez une question à l’agent et exportez les notes en Markdown.

Les listes et diffs de PR GitHub utilisent `gh` et le dépôt configuré sur `origin`.

## Éditer, explorer et exécuter

| Fonction | Ce que vous pouvez faire |
| --- | --- |
| **Explorateur et éditeur** | Ouvrir rapidement un fichier, déplacer un fichier par glisser-déposer, le copier avec `Ctrl` ou comparer deux fichiers côte à côte. Si un fichier ouvert change sur disque, SVLight recharge la version propre ou signale le conflit avec les modifications locales. |
| **Navigation** | Chercher dans le projet, suivre une définition et afficher les diagnostics avec les serveurs LSP installés. Python peut utiliser le `.venv` du projet. |
| **Markdown et Jupyter** | Prévisualiser les tableaux et diagrammes Mermaid. Ouvrir et modifier un notebook, relire son diff cellule par cellule et exécuter les cellules avec un noyau compatible. |
| **Terminal** | Ouvrir un PowerShell dans le dossier, coller une commande proposée dans un chat ou envoyer une sélection du terminal à un agent. |

Quelques raccourcis pour commencer :

| Action | Raccourci Windows |
| --- | --- |
| Ouvrir un fichier par son nom | `Ctrl+P` |
| Chercher dans le projet | `Ctrl+Maj+F` |
| Afficher l’aperçu Markdown | `Ctrl+Maj+V` |
| Afficher ou masquer le panneau agents | `Ctrl+Alt+B` |
| Ouvrir la palette de commandes | `Ctrl+Maj+P` |

## Architecture et mémoire

SVLight utilise **Rust et Tauri 2** pour le cœur et **WebView2** pour la fenêtre Windows. L’éditeur, le terminal et les agents se chargent à la demande. Les fils d’une même fenêtre partagent la WebView. Le nombre d’agents structurés actifs est limité à dix par fenêtre.

Un relevé historique a mesuré **264,1 Mio** de mémoire privée résidente en médiane sur six lancements Windows, avec un dépôt ouvert, le terminal replié et les agents arrêtés. Ce chiffre donne un repère pour le repos. Une comparaison avec **VS Code** doit mesurer le même dépôt, les mêmes fichiers et le même nombre de sessions actives, en incluant les processus enfants dans les deux cas.

## Compiler depuis les sources

Sur Windows, installez WebView2, **Node.js 22.12 ou plus**, Rust avec la cible MSVC et les outils de compilation Visual Studio C++. À la racine du dépôt, lancez :

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run desktop:build
& .\src-tauri\target\release\svlight.exe
```

Pour utiliser Claude Code, lancez également `npm.cmd run claude:install`. Pour exécuter des notebooks, installez **Python 3.11 ou plus**, `jupyter_client` et le noyau requis, par exemple `ipykernel`. Pour le LSP, installez le serveur de votre langage et démarrez-le avec le bouton **LSP**.

## Licence

SVLight est distribué sous [GNU AGPL v3 ou ultérieure](LICENSE). Les CLI, adaptateurs, dépendances et logos gardent leurs propres licences ou conditions.
