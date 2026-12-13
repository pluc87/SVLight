# Guide SVLight

Éditeur Windows avec des onglets de fichiers, des diffs Git, un terminal PowerShell et des onglets Codex, Claude Code, Vibe et OpenCode. L’interface tourne dans WebView2 et appelle le cœur Rust de Tauri directement.

## Lancer

Ouvre `src-tauri/target/release/svlight.exe`, puis choisis **Ouvrir un dossier**. Tu peux aussi lui passer un chemin dans PowerShell.

```powershell
& .\src-tauri\target\release\svlight.exe 'D:\chemin\vers\ton\projet'
```

- **Nouvelle fenêtre** ouvre une autre fenêtre sur le même projet, avec les agents arrêtés. **Ouvrir un dossier** propose les huit derniers dossiers ouverts, puis **Parcourir…** pour en choisir un autre.
- La rangée des onglets porte les commandes de fenêtre. Ses zones libres permettent de déplacer la fenêtre. La barre d’activité donne accès aux fichiers, à la recherche, à Git, aux agents et au terminal. Le terminal démarre replié.
- **Fichiers** ouvre l’éditeur. `Ctrl+S` enregistre. **Git** affiche la branche et les diffs locaux et indexés. `+` indexe, `−` retire de l’index. Le commit utilise l’identité Git du projet.
- **Recherche** (`Ctrl+Maj+F`) ouvre chaque résultat à sa ligne. La case **Expression régulière** s’applique aussi à l’aperçu du remplacement. Utilise `$1` ou `${nom}` pour reprendre un groupe capturé.
- L’éditeur complète le code selon la langue et les mots du fichier, ferme les délimiteurs, replie les blocs et propose des diagnostics syntaxiques. Le panneau de symboles navigue dans les fichiers JavaScript, TypeScript, Python, Rust et Go.
- En JavaScript et TypeScript, F12 suit une définition au-delà du fichier ouvert. Le clic droit propose aussi la définition du type, les implémentations et les références. L’analyse couvre les sources du dossier et les buffers ouverts. Elle charge le moteur à la demande et le libère après 45 secondes d’inactivité. Les dépendances installées et les très grands dossiers sont hors de ce périmètre.
- Le clic droit et `Maj+F10` ouvrent les actions de l’éditeur, dont couper/copier/coller, annuler, commenter, replier, rechercher/remplacer, aller à la ligne et rechercher dans le projet. Ces actions sont aussi accessibles au clavier.
- Le clic droit dans l’arborescence propose de copier le chemin, de révéler le fichier dans l’Explorateur, de le dupliquer, de le déplacer ou d’ouvrir un terminal dans son dossier. Un serveur LSP compatible peut proposer des mises à jour d’imports lors du déplacement.
- **Terminal** ouvre un PowerShell. Le bouclier ouvre un PowerShell administrateur dans une fenêtre Windows après validation de l’UAC. Les séparateurs ajustent la taille des panneaux.
- **Démarrer Codex** charge son catalogue de modèles. Le réglage compact au pied du chat s’ouvre pour choisir le modèle, l’intensité ou la vitesse. **Compacter** demande à Codex de résumer le contexte du fil.
- **Historique** retrouve les sessions locales Codex du dossier, y compris les archives, et charge leurs messages par pages. Les liens vers les fichiers du dossier ouvrent l’éditeur à la ligne citée.
- Le panneau Codex masque les appels d’outils et les résumés de réflexion. **Détails** les affiche à la demande. Les autorisations et erreurs restent visibles.
- **Démarrer Vibe** ouvre la conversation graphique via `vibe-acp`. Elle affiche les réponses en direct et les autorisations, propose le modèle et son intensité et reprend les sessions du dossier. **Terminal Vibe** donne accès à la CLI interactive.
- **▶** démarre l’agent sélectionné. Claude Code et OpenCode ont une conversation graphique avec leurs réglages natifs. Les modes d’autorisation de Codex et Claude sont visibles dans la barre de saisie. `Entrée` envoie et `Maj+Entrée` insère une nouvelle ligne.
- **Compte et profil**, en bas de la barre d’activité, choisit le profil de la fenêtre et permet de sélectionner l’outil dont on veut voir ou configurer la connexion. Chaque profil isole les données de Codex, Claude Code, Vibe et OpenCode. Les historiques mettent en cache les derniers titres et identifiants par profil et dossier.
- Une ampoule sur la ligne active donne accès aux actions IA (`Ctrl+.`). Le moteur et le modèle se règlent dans la barre de l’éditeur. Les modifications proposées sont appliquées au buffer après validation. `Ctrl+Maj+V` ouvre l’aperçu d’un fichier Markdown.
- Le menu **⋯** d’une conversation permet de copier le prompt ou la discussion affichée et de coller dans le prompt. Le clic droit sur un message permet de le copier ou de le reprendre comme brouillon. Une image collée est jointe si le protocole la prend en charge. Sinon, elle s’ouvre en aperçu.
- **Expliquer ce diff** dans une revue de tour lance une action IA avec le modèle choisi dans l’éditeur. Les fichiers observés pendant un tour peuvent venir de tout processus qui a écrit dans le dossier.
- Les actions IA Codex démarrent le panneau si nécessaire, puis réutilisent son processus avec un fil éphémère en lecture seule. Les actions Claude, Vibe et OpenCode utilisent leur mode isolé.
- Le clic droit sur un onglet permet de l’épingler, de fermer les autres ou d’ouvrir l’historique local. La restauration utilise la version du disque vérifiée à l’ouverture du dialogue. Depuis la recherche projet, prévisualise le remplacement avant de l’appliquer.
- **Problèmes** regroupe les diagnostics LSP des fichiers ouverts. Dans Git, **Blame**, **Revue Git** et **Stash** permettent de consulter l’origine des lignes et de travailler avec les commits ou les stashes.
- Dans **Git → Worktrees**, lance l’agent sélectionné dans un nouveau dossier associé à une branche dédiée. Le worktree part du dernier commit. Après avoir commité le résultat, relis le diff dans la fenêtre du dépôt et fusionne le commit relu dans la branche d’intégration active. En cas de conflit textuel, choisis une résolution pour chaque bloc, indexe le fichier puis termine la fusion. Une fois la fenêtre du worktree fermée, **Supprimer le worktree** retire son dossier et sa branche. La suppression exige un arbre propre et signale les commits non fusionnés.
- La revue de tour conserve le HEAD de départ sous `refs/svlight/turn-…`. Elle affiche les commits ajoutés et retirés en cas de réécriture. La restauration exige un arbre et un index propres. SVLight garde les 20 références de sauvegarde de tour les plus récentes. Le bouton **Push** avertit avant un push forcé et vérifie la version distante attendue. Un `git push --force` exécuté directement par un agent dépend de ses autorisations, de son accès réseau et des protections de la branche distante. Les références de sauvegarde sont locales.
- Dans **Problèmes**, **Corriger avec l’agent** envoie un diagnostic à la conversation sélectionnée. **Tâches du projet** lance les scripts npm ou les tests Cargo et pytest détectés, avec un délai maximal de 15 minutes et un bouton **Arrêter la tâche**. Tu peux envoyer un extrait d’un échec réel à l’agent.
- `Alt+1` à `Alt+9` sélectionnent un onglet. `Ctrl+=` et `Ctrl+-` changent le zoom de l’éditeur. Clique dans la marge des signets pour en poser un, puis navigue avec `Ctrl+F2` et `Ctrl+Maj+F2`. La barre d’état donne accès aux conversions de texte et à la minicarte.
- **Compte et profil** contient le thème, l’accent, le masquage visuel des secrets détectés et les raccourcis de la fenêtre. Le masquage concerne l’affichage du texte dans l’éditeur.
- Chaque agent a son bouton d’arrêt. Fermer la fenêtre libère ses processus. OpenCode 2 démarre avec son serveur privé.
- L’aperçu Markdown et les réponses des agents affichent les tableaux GFM et les diagrammes Mermaid. Le bouton ↵ ou `Alt+Z` replie visuellement les longues lignes.

Les agents utilisent leurs installations et connexions habituelles. SVLight cherche les commandes installées hors du dossier de travail. Il sait aussi repérer Codex et Claude Code dans leurs extensions VS Code. Les variables `VSLIGHT_CODEX`, `VSLIGHT_CLAUDE_ACP`, `VSLIGHT_VIBE_ACP` et `VSLIGHT_OPENCODE` permettent d’indiquer un chemin explicite.

## Relecteur de mission

Dans **Fils liés**, choisissez un coordinateur, renseignez l’objectif commun et ouvrez **Relecteur de mission**. Indiquez ce que le relecteur doit examiner et quelles décisions vous gardez. Vous pouvez choisir son agent, son modèle et son intensité indépendamment du coordinateur.

- **Conseil** garde le compte rendu dans le panneau. **Transmettre au coordinateur** le met en file quand vous le décidez.
- **Relance automatique** transmet le compte rendu au coordinateur après chaque revue. Celui-ci peut proposer des tâches indépendantes pendant qu’une décision bloque un autre chantier. Les tâches issues de cette relance restent à valider dans **Décisions**.
- La revue est prévue toutes les six heures par défaut. **Relire maintenant** déclenche une revue pendant que SVLight est ouvert. Une revue échue est reprise à la réouverture si le groupe est actif. Codex et Claude Code reçoivent le niveau de raisonnement de leur protocole ou CLI. Pour Vibe et OpenCode, l’intensité fait partie de la consigne de relecture.

## Notebooks et LSP

- Ouvre un `.ipynb` pour voir ses cellules, ses sorties texte et ses images. Git affiche les changements par cellule. Le bouton `{ }` affiche le JSON ou son diff.
- Le crayon permet de modifier une cellule. **Exécuter la cellule** lance le noyau indiqué par le notebook dans un dossier de confiance. Les cellules partagent l’état du noyau. En fin d’exécution, SVLight enregistre les sorties dans le `.ipynb` si sa version sur disque n’a pas changé.
- L’exécution utilise Python 3.11 ou plus, `jupyter_client` et le noyau installé qui correspond au notebook, par exemple `ipykernel` pour Python. **Utiliser le .venv du projet** lance un notebook Python avec l’interpréteur de ce dossier si `ipykernel` y est installé. `SVLIGHT_PYTHON` permet de régler l’interpréteur utilisé pour lancer les autres noyaux.
- Dans un dossier de confiance, le bouton **LSP** démarre ou arrête le serveur du fichier ouvert. Le serveur doit être dans le PATH ou être désigné par un chemin absolu hors du dossier de travail. En cas d’arrêt inattendu, survole le message dans la barre d’état pour lire les dernières lignes d’erreur du serveur.
- Si le dossier choisi est dans un dépôt, SVLight propose d’ouvrir la racine Git. Annuler garde le sous-dossier comme périmètre de travail. La recherche de racine s’arrête au dossier personnel.
- Pyright reçoit automatiquement le chemin de l’interpréteur du `.venv` à la racine du dossier ouvert. Redémarre le serveur LSP si tu crées l’environnement après son démarrage.

| Fichiers | Serveur | Variable pour un chemin personnalisé |
| --- | --- | --- |
| Python | `pyright-langserver` | `SVLIGHT_LSP_PYTHON` |
| Rust | `rust-analyzer` | `SVLIGHT_LSP_RUST` |
| JavaScript et TypeScript | `typescript-language-server` | `SVLIGHT_LSP_TYPESCRIPT` |
| Terraform | `terraform-ls` | `SVLIGHT_LSP_TERRAFORM` |
| YAML | `yaml-language-server` | `SVLIGHT_LSP_YAML` |
| Dockerfile | `docker-langserver` | `SVLIGHT_LSP_DOCKER` |

## Confiance des dossiers

Un dossier inconnu s’ouvre en **mode restreint**. La lecture, l’édition, la recherche locale et la navigation restent disponibles. Lancer un agent, utiliser Git, ouvrir un terminal et envoyer une sélection à un modèle exigent une confirmation native de confiance. Le statut du dossier permet de retirer cette confiance. SVLight arrête alors les agents et les terminaux intégrés du dossier.

Le terminal PowerShell s’ouvre avec `-NoProfile`. SVLight intercepte les séquences OSC 8 et OSC 52 et charge les ressources de l’interface localement. Git désactive le moniteur de fichiers configuré et les extensions de diff. Un commit explicite dans un dossier fiable peut toujours utiliser les hooks Git configurés.

Les nouveaux profils Codex utilisent le coffre du système. Les profils déjà connectés via un fichier d’authentification conservent leur stockage. Chaque autre CLI gère ses propres identifiants.

## Versions des agents

Le menu **Compte et profil** contient un lien vers l’installation officielle de chaque outil. ZCode utilise son protocole local pour ouvrir une conversation graphique si `zcode` est dans le PATH ou si `VSLIGHT_ZCODE` indique son exécutable. Choisis **ZCode**, puis **Se connecter à Z.ai…**. SVLight ouvre la page officielle dans le navigateur et ZCode enregistre la connexion pour le profil actif après validation.

**Compte et profil** compare la version locale à la dernière publication stable de Codex, Claude Code, Vibe, OpenCode ou ZCode. La consultation a lieu à l’ouverture du menu ou au changement d’outil et le résultat est mis en cache pendant six heures. Au démarrage dans un dossier de confiance, une notification non bloquante signale chaque nouvelle version d’une CLI installée une seule fois. Les mises à jour s’effectuent via le canal d’installation de chaque CLI. L’adaptateur Claude ACP fourni par le projet est épinglé dans `tools/claude-acp/package-lock.json`. Une mise à jour de cet adaptateur passe par une modification du verrou, un audit, puis `npm run claude:install`.

**Mettre à jour** apparaît pour les CLI dont le canal est reconnu. SVLight lance le programme d’installation quand la CLI est arrêtée, puis relit la version. Une CLI Codex fournie par l’extension VS Code suit les mises à jour de cette extension. Le lanceur ZCode préparé par SVLight utilise la connexion locale de ZCode et peut être reconstruit depuis un tag officiel compatible avec sa chaîne Node.js et pnpm.

## Coordination

Dans **Fils liés**, crée un groupe. L’onglet **Fils** permet de lier la conversation affichée ou d’en choisir une dans l’historique local. Dans **Boîte**, ouvre **Nouvelle passation** et choisis le destinataire. Les groupes et les boîtes sont locaux au dossier et au profil. Ouvre une passation puis clique sur **Préparer le brouillon** pour l’insérer dans le fil choisi. L’envoi se fait dans le chat. L’onglet **Archives** permet de rouvrir une passation archivée.

Le panneau **Sous-agents** affiche les événements transmis par Codex, Claude, Vibe et OpenCode avec les extraits disponibles dans le fil courant.

## Compiler

Les adaptations système se trouvent dans `src-tauri/src/platform/` et `process_job.rs`. Les builds natifs pour publication se lancent manuellement. La CI automatique vérifie le frontend, le formatage Rust, les dépendances et leurs licences sous Ubuntu. Pour lancer Clippy et les tests Rust sous Windows, ouvre **Actions → Windows Rust → Run workflow**. Le parcours graphique et le packaging ont été développés pour Windows. Sur Unix, le shell intégré utilise zsh, bash ou sh selon le système. La connexion interactive des CLI passe par le terminal système.

Windows, WebView2, Rust avec la cible MSVC, Visual Studio Build Tools C++ et Node.js 22.12 ou plus. Node sert à assembler l’interface.

```powershell
npm.cmd ci --ignore-scripts --cache .npm-cache
npm.cmd run claude:install
npm.cmd run desktop:build
```

Les [versions publiées](https://github.com/pluc87/SVLight/releases) proposent aussi `svlight.exe` compilé lors de la publication manuelle. Ce binaire n’est pas signé : Windows SmartScreen affiche un avertissement au premier lancement. Vérifie l’empreinte avant de l’ouvrir, puis choisis **Informations complémentaires** et **Exécuter quand même**.

```powershell
(Get-FileHash .\svlight.exe -Algorithm SHA256).Hash   # à comparer avec SHA256SUMS.txt
```

Le binaire publié n’embarque pas l’adaptateur Claude ACP. Pour la conversation Claude Code, installe `@agentclientprotocol/claude-agent-acp` dans le PATH ou indique son chemin dans `VSLIGHT_CLAUDE_ACP`.

Le terminal, l’éditeur et les agents sont chargés à la demande. Les fenêtres ouvertes depuis SVLight partagent le même cœur Rust et le même profil WebView2. Chaque fenêtre dispose de ses propres processus d’agents et de terminaux. Le terminal conserve jusqu’à 1 000 lignes de défilement et le flux Codex en direct jusqu’à 250 blocs.

## Mesures historiques de mémoire

La comparaison à réaliser avec VS Code doit ouvrir le même projet sur la même machine, avec les mêmes fichiers et un nombre identique de sessions Codex actives. Mesurer séparément le repos et les tours en cours, en additionnant les processus de chaque application et de ses agents.

Médiane de trois lancements avec des profils neufs. Les deux versions ouvrent le même dépôt de test dans une seule fenêtre, sans agent actif. Les valeurs totalisent la mémoire privée résidente des applications et de leurs processus enfants. La colonne PowerShell comprend le shell et sa console.

| Version | Au repos | PowerShell ouvert |
| --- | ---: | ---: |
| Prototype Edge + Node | 531 Mio | 593 Mio |
| SVLight 0.2, Tauri + WebView2 | 239 Mio | 242 Mio |

Un relevé historique après huit secondes donnait 159,6 Mio pour SVLight, avec trois valeurs comprises entre 157,4 et 160,5 Mio. Ce relevé décrit une ancienne version de SVLight.

Le 27 novembre 2026, trois builds release ont été comparés sur Windows (build 26300), avec le même dépôt de test. Chaque lancement utilise une fenêtre, un profil neuf, le mode restreint et le terminal replié. Les agents sont arrêtés. À huit secondes, la mesure additionne la mémoire privée résidente de SVLight et de ses six processus WebView2.

| Révision | Lancements | Médiane | Min.–max. |
| --- | ---: | ---: | ---: |
| Avant l’audit (`1580478`) | 3 | 248,5 Mio | 248,2–263,3 Mio |
| Avant les ajouts éditeur et Git (`22ad839`) | 6 | 253,2 Mio | 251,8–297,2 Mio |
| Avec les ajouts éditeur et Git | 6 | 264,1 Mio | 253,4–293,1 Mio |

Les six mesures par build viennent de deux séries alternées de trois lancements. Dans la série qui détaille les rôles WebView2, le processus GPU du build avec les ajouts occupe 187,8 Mio en médiane. Le reste de l’arbre occupe 73,0 Mio, contre 70,1 Mio pour `22ad839`.

Sur Windows, SVLight demande à WebView2 de réduire sa cible mémoire quand une fenêtre perd le focus et de la rétablir quand elle le reprend. Sur ce PC, avec le même fichier ouvert dans deux fenêtres dont une en arrière-plan, la médiane de trois essais passe de 538,9 à 510,3 Mio après huit secondes, puis de 320,9 à 296,1 Mio après vingt-cinq secondes.

Les options ci-dessous ont été testées au lancement via `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, avec trois profils neufs par option. La mémoire privée résidente est mesurée à huit secondes. Les temps de trame au 95e percentile sont mesurés pendant le défilement d’un fichier JavaScript de 18 000 lignes dans CodeMirror et de 850 lignes dans xterm.

| Option WebView2 | Mémoire au repos | Éditeur p95 | Terminal p95 |
| --- | ---: | ---: | ---: |
| Accélération par défaut | 256,3 Mio | 17,5 ms | 17,5 ms |
| `--force-gpu-mem-available-mb=128` | 256,8 Mio | 17,4 ms | 17,5 ms |
| `--disable-gpu-rasterization` | 186,5 Mio | 17,4 ms | 17,5 ms |
| `--disable-gpu` | 100,3 Mio | 16,7 ms | 16,7 ms |

Avec `--disable-gpu-rasterization`, WebView2 compose toujours l’affichage sur le GPU et rastérise sur le CPU. Le temps CPU médian du thread principal du renderer est de 274 ms dans l’éditeur et 246 ms dans le terminal, contre 282 et 248 ms avec l’accélération par défaut. Ces mesures portent sur ce scénario de défilement et sur ce PC. La charge CPU totale, dont celle des threads de rastérisation, est hors de ce relevé.

## Licence

Copyright © 2026 Énergies Territoires.

SVLight est un logiciel libre distribué sous licence [GNU Affero General Public License](../LICENSE), version 3 ou toute version ultérieure (`AGPL-3.0-or-later`). Il est fourni sans aucune garantie.

Les dépendances gardent leur propre licence. `cargo deny --manifest-path src-tauri/Cargo.toml check --config deny.toml licenses` vérifie celles des crates Rust. L’adaptateur Claude ACP télécharge `@anthropic-ai/claude-agent-sdk`, qui relève des conditions d’Anthropic et non de cette licence. Les binaires publiés ne l’incluent pas.

Les noms et logos de Codex, Claude, Vibe et OpenCode (`ui/assets/`) appartiennent à leurs propriétaires respectifs. Ils servent uniquement à identifier les outils pris en charge. SVLight n’est ni affilié à ces éditeurs ni approuvé par eux.
