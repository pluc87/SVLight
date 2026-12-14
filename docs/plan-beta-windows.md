# SVLight · Plan de stabilisation de la bêta Windows

Point de départ au 13 décembre 2026 · version 0.4.0 · commit `594439a`

Le scénario qui décide de la sortie est celui d’une journée de travail. On ouvre plusieurs dépôts, on confie des tâches à dix fils dans une fenêtre, on ferme le portable, puis on revient. On doit retrouver ses brouillons, savoir ce qui a réellement été remis, arbitrer les questions restantes et relire le code modifié. Une mise à jour de SVLight doit préserver cet état.

Ce document propose un ordre de travail et des critères de validation. Les seuils et les charges sont des estimations à réviser après le premier essai. Les résultats déjà observés sont indiqués séparément.

## Ordre de livraison

| Étape | Ce qu’on pourra essayer | Charge estimée |
| --- | --- | ---: |
| Préparation | Reproduire une panne et observer un tour sans enregistrer le contenu des conversations | 2 à 3 j |
| [1. Fiabilité des fils](#1-fiabilité-des-fils) | Reprendre après une coupure, distinguer un agent occupé d’un arrêt, retrouver une décision | 7 à 10 j |
| [2. Ergonomie](#2-ergonomie) | Obtenir le bon menu au clic droit, retrouver une action et suivre dix fils sans agrandir les panneaux | 4 à 6 j |
| [3. Installation et mises à jour](#3-installation-et-mises-à-jour) | Installer sur une machine vierge, mettre à jour et revenir à la version précédente | 5 à 8 j |
| [4. Comparaison avec VS Code](#4-comparaison-avec-vs-code) | Refaire les mêmes mesures sur les deux applications et lire les résultats bruts | 3 à 5 j |
| [5. Endurance](#5-endurance) | Faire travailler dix fils pendant huit heures, puis vérifier les résultats et les ressources libérées | 4 à 6 j |

**Total indicatif de 25 à 38 jours de travail pour une personne**, hors délais d’obtention d’un certificat, durée des campagnes et corrections importantes révélées par les essais. Les étapes peuvent se chevaucher.

1. **Dès le départ**, conserver le binaire de référence, réaliser les premières mesures du chantier 4, puis reproduire les incidents de reprise et corriger le clic droit. Lancer aussi la préparation de la signature Windows.
2. **Première version interne**, livrer les fils fiables et les menus, avec un essai automatique de 20 minutes à chaque changement important. Tester en parallèle l’installation sur une machine vierge.
3. **Version candidate**, figer un commit, produire son installateur et faire les comparaisons et les essais de nuit sur le même binaire. Rejouer les scénarios touchés après chaque correction.

### Banc commun aux cinq chantiers

- Utiliser le [planning de démonstration](demo-planning.mjs), un deuxième dépôt indépendant et un gros projet synthétique. Chaque essai dispose de son propre profil, de ses propres dossiers et de ses propres historiques.
- Versionner de petites CLI de test qui parlent les protocoles utilisés par Codex et les adaptateurs ACP. Elles savent attendre, envoyer une réponse par morceaux, demander une autorisation, s’arrêter et reprendre. Le pilote de test connaît la liste exacte des messages attendus.
- Attribuer des identifiants distincts au message, à la tentative de remise et au tour. Consigner les transitions, le temps écoulé, le type d’agent, les erreurs et la taille des données. Garder hors du journal technique les prompts, pièces jointes, chemins privés et identifiants de compte. Prévoir une limite de taille et une rotation.
- Exécuter les tests rapides de logique dans la CI existante. Garder les campagnes Windows et les essais longs sur déclenchement manuel. Conserver pour chaque essai le commit, les versions, le scénario, la graine aléatoire, les mesures et les écarts.

## 1. Fiabilité des fils

**Critère principal** — après une interruption, chaque demande acceptée par SVLight doit être retrouvée avec son destinataire et un état explicite. Une remise incertaine ne doit jamais provoquer automatiquement une seconde exécution.

### 1.1 Reproduire avant de modifier le stockage

La [liste des conversations](../ui/active-conversations.js) et la [sauvegarde Rust](../src-tauri/src/conversation_checkpoint.rs) sont limitées à dix entrées par dossier et profil. La [limite d’exécution](../src-tauri/src/agent_slots.rs) est calculée par fenêtre. Ces unités différentes justifient un test prioritaire. La perte d’onglets dans ce cas reste à confirmer.

| Essai | Manipulation | Résultat attendu |
| --- | --- | --- |
| Deux fenêtres, un dossier | Ouvrir 6 fils différents dans chacune, même profil. Fermer dans les deux ordres, puis recommencer après un arrêt brutal. | Les 12 fils sont retrouvables, répartis sans dépasser 10 actifs par fenêtre. Aucun fil n’est repris deux fois. |
| Deux profils | Ouvrir le même dépôt sous deux profils, renommer les fils, changer le mode d’autorisation, redémarrer. | Zéro mélange de compte, brouillon, historique, autorisation ou file d’attente. |
| Historique volumineux | Ouvrir un historique synthétique de 500 Mio avec images et messages longs. Interrompre la première lecture. | Derniers messages visibles par pages, erreur isolée au fil, démarrage suivant utilisable. |
| Agent indisponible | Retirer la CLI de test, simuler une connexion expirée puis un verrou d’écriture. | Cause précise et action utilisable. Les autres fils continuent et le brouillon est conservé. |
| Fichier modifié pendant le tour | Modifier sur disque un fichier ouvert avec et sans modifications locales. | Rechargement du fichier intact ou comparaison proposée avant toute écriture conflictuelle. |

### 1.2 Séparer la reprise des onglets et la remise des messages

1. **Onglets.** Conserver la sauvegarde aux changements, toutes les quinze secondes et à la fermeture. Identifier chaque fenêtre restaurable, mémoriser l’ordre et le fil sélectionné. Une fermeture explicite de fil doit survivre au redémarrage. Un ancien état ne doit pas ressusciter un fil fermé. Migrer une copie de l’ancien format et tester le retour arrière.
2. **Brouillons.** Enregistrer localement le texte par dossier, profil, agent et fil. Prévoir l’effacement volontaire. Une pièce jointe devenue inaccessible est signalée avant envoi. Ne jamais l’envoyer à un autre fil après une bascule d’onglet.
3. **Remise.** Les [groupes](../ui/linked-threads.js) stockent aujourd’hui leur état dans la WebView. Donner au cœur Rust la responsabilité de la file durable et de sa révision. Enregistrer une demande avant d’annoncer sa prise en charge. Conserver le même identifiant lors d’une nouvelle tentative. Les fenêtres consultent la même file et une seule prend en charge un envoi.
4. **Après coupure.** Si l’envoi n’a pas commencé, reprendre la file. Si la CLI a pu accepter la demande, chercher une confirmation dans son historique lorsqu’il le permet. Sans preuve, afficher **Remise à vérifier** avec le dernier événement, le destinataire et les actions **Ouvrir le fil** et **Renvoyer**. Signaler le risque de doublon avant renvoi. Réserver **Lu** aux protocoles qui le confirment réellement.
5. **Messages visibles.** Rattacher réponses partielles, réponse finale et historique au même tour. Une réponse vide ou tardive ne doit pas effacer le texte déjà rendu. Distinguer le tour interrompu d’une réponse achevée. Tester l’envoi pendant un autre tour et le changement d’onglet pendant la réponse.

### 1.3 Rendre les blocages compréhensibles

- Remplacer progressivement les comparaisons de textes d’erreur dans [la remise des messages](../ui/thread-exchange.js) par des codes stables. Distinguer agent occupé, processus arrêté, connexion requise, limite atteinte, dossier sans confiance et écriture déjà en cours ailleurs. Afficher l’explication en français ou en anglais.
- Afficher le dernier signe d’activité. Une commande silencieuse de deux heures peut être légitime. Une temporisation seule ne donne jamais l’autorisation de relancer le travail. En cas d’arrêt confirmé, avertir sur l’onglet et dans le journal, même panneau masqué.
- Préserver la distinction entre coordinateur et relecteur. Une question mise à jour conserve son identité. Une réponse envoyée avec `Ctrl+Entrée` concerne la version affichée. Une décision modifiée entre-temps doit être relue. Les tâches issues d’une relecture restent à valider, même avec **Tâches auto**.
- Vérifier la saturation de la file à 150 éléments, la pause d’une seule paire et la fin d’une tâche pendant une pause. Ne jamais évincer une demande encore en attente pour ranger le journal.

**Validation proposée.** Cent cycles de fermeture normale et cent interruptions réparties avant remise, après acceptation, pendant une réponse et après sa fin. Comparer les identifiants attendus et observés. Zéro demande disparue, exécution automatique en double, attribution au mauvais fil ou élévation d’autorisation. Chaque cas incertain reste visible et exploitable.

## 2. Ergonomie

### 2.1 Première correction visible, le clic droit

**Constat sur la version Windows de référence.** Dans une fenêtre isolée, un clic droit sur une ligne de code, un fichier, un onglet ou un tableau d’une réponse ouvre un menu SVLight. Le terminal ouvre son propre menu. Sur le fond de l’explorateur, l’espace libre des onglets, le brouillon Codex, un titre ou un paragraphe Markdown, le titre de la revue Git, une ligne du diff et le bouton de retour à la ligne, l’application laisse passer le menu par défaut. La sonde a mesuré l’événement avant d’empêcher l’ouverture du menu natif.

| Cible | Actions prioritaires proposées |
| --- | --- |
| Fond de l’explorateur | Nouveau fichier, nouveau dossier, actualiser. Indiquer le dossier de destination, notamment dans un projet multi-dépôts. |
| Fichier ou dossier | Ouvrir à droite, copier le chemin relatif, renommer, déplacer. Regrouper les actions moins fréquentes. |
| Fond des onglets | Nouveau fichier, nouveau notebook, rouvrir le dernier onglet fermé. |
| Onglet de fichier ou d’agent | Fermer, fermer les autres si applicable, épingler ou renommer selon le type. Distinguer fermer un fil et arrêter son agent. |
| Code et gouttière | Copier, coller, aller à la définition, références, ajouter une note, actions IA. Conserver la sélection quand on clique dedans. |
| Prompt, recherche, champ de décision | Annuler, rétablir, couper, copier, coller et tout sélectionner. Respecter l’historique de saisie, le curseur et la lecture seule. |
| Réponse, commande, lien | Copier la sélection en priorité, puis le bloc ou le message. Proposer le collage dans le terminal avec aperçu des commandes multilignes. |
| Markdown et diff | Copier, ouvrir le lien ou le fichier, copier la référence. Dans le diff, commenter le bloc ou demander une explication. |
| Terminal, Nano, lecteur plein écran | Conserver les actions propres au programme. Aucun clic droit ne doit envoyer une commande ou une touche de sortie à lui seul. |
| Surface sans action utile | Fermer le menu précédent, sans ouvrir de menu du navigateur ni fabriquer une liste vide. |

**Présentation.** Viser cinq à huit actions de premier niveau, avec des groupes séparés par un trait discret. Afficher les raccourcis réellement configurés à droite. Sur un bloc de code, placer **Copier le bloc** en tête, ou **Copier la sélection** si du texte est sélectionné. Réunir les actions IA dans un seul sous-menu. Un clic droit sur une zone vide ne doit jamais agir sur le dernier fichier sélectionné.

**Réalisation.** Conserver les comportements spécialisés de [CodeMirror](../ui/editor-menu.js) et du [terminal](../ui/terminal-panel.js). Faire converger les autres menus vers le [composant commun](../ui/action-popover.js). Donner la priorité à la cible précise, par exemple un lien dans un tableau. Ajouter une gestion de dernier recours pour les clics encore libres. Un simple blocage global ferait perdre les fonctions d’édition des champs.

**Validation.** Pour chaque ligne du tableau, tester clic droit, touche Menu et `Maj+F10` quand la cible peut recevoir le focus. Vérifier Échap, flèches, Entrée, retour du focus, sélection conservée, coins de fenêtre, thèmes clair et sombre, français et anglais. Un seul menu visible, aucune commande dirigée vers un autre fil si l’onglet change pendant le collage. En mode restreint, vérifier que les actions Git, terminal et agents restent inaccessibles. Compléter le test des événements par un contrôle visuel du véritable menu Windows.

### 2.2 Retrouver les actions importantes dans un panneau étroit

1. Tester à 320, 420 et 600 px de largeur de panneau, avec un affichage Windows à 100 %, 125 % et 150 %. Garder visibles le nom du projet, le fil actif, l’autorisation, l’action d’envoi ou d’arrêt et toute demande bloquante. Mettre les actions secondaires dans un menu accessible au clavier.
2. Unifier les états des onglets, du journal et des décisions. Utiliser une animation pour le travail en cours, une icône et un libellé pour une attente. Ne pas dépendre de la couleur. Afficher un compteur compact lorsque le panneau est masqué.
3. Conserver le défilement choisi par l’utilisateur, le brouillon et les pièces jointes au changement de fil. Rendre explicite le retour au dernier message. Vérifier que les messages entre agents restent repliés par défaut.
4. Retirer le prénom personnel imposé dans les nouvelles consignes et les libellés de décision. Utiliser le profil courant, tout en sachant relire les anciennes directives `LUC`. L’identité d’une décision vient de la saisie humaine dans l’interface.

**Essai utilisateur proposé.** Demander à cinq personnes de retrouver un fil bloqué, répondre à une décision, copier une commande, masquer et réafficher les agents puis commenter un diff. Au moins quatre doivent terminer chaque action sans aide. Noter le premier clic erroné et le temps par geste.

## 3. Installation et mises à jour

Aujourd’hui, le [workflow de publication](../.github/workflows/release.yml) prépare un exécutable Windows non signé, sa licence et ses empreintes. La [configuration Tauri](../src-tauri/tauri.conf.json) désactive encore la création d’un paquet d’installation. Le [suivi des versions des CLI](../ui/cli-updates.js) existe déjà. Il faut distinguer la mise à jour de SVLight de celle des outils qu’il pilote.

### 3.1 Installer et ouvrir son premier projet

1. Produire un installateur Windows par utilisateur. Garder une version portable pour les essais. Détecter le besoin de WebView2 et expliquer comment le satisfaire. Tester sur une machine sans Rust, Node.js, VS Code ni CLI.
2. Créer une entrée dans le menu Démarrer et proposer un raccourci Bureau. Les deux doivent pointer vers un emplacement stable après chaque mise à jour. Ne conserver aucune dépendance au dossier de compilation du développeur.
3. Au premier lancement, proposer **Ouvrir un dossier**, **Essayer un exemple** et **Configurer un agent**. Pour rendre l’exemple indépendant de Node.js à l’installation, préparer ses fichiers pendant la fabrication du paquet. Signaler séparément les prérequis de Git et de l’exécution des tests.
4. Afficher par outil l’installation détectée, la version, le compte lorsqu’il est disponible et l’action suivante. Vérifier notamment Claude sans VS Code, Vibe et ZCode avec retour du navigateur, puis l’annulation de la connexion. Aucun démarrage des cinq agents pour afficher l’écran d’accueil.

### 3.2 Mettre à jour sans interrompre une session

- **Publication.** Faire correspondre tag, versions npm, Cargo et Tauri. Signer l’installateur Windows et les paquets de mise à jour. Prévoir la gestion des clés et une procédure de rotation. Tant que la chaîne de vérification n’est pas opérationnelle, conserver une distribution manuelle.
- **Détection.** Prévoir un canal stable et un canal bêta volontaire. Afficher une notification discrète avec la version, les changements, **Installer à la fermeture** et **Plus tard**. Mutualiser la vérification entre fenêtres. Un échec réseau doit laisser l’éditeur utilisable.
- **Application.** Une seule fenêtre pilote l’opération. Vérifier le paquet avant remplacement, demander les sauvegardes nécessaires et attendre la fin des tours actifs. Une fenêtre fermée ne suffit pas si une autre travaille encore. Ne jamais valider automatiquement une autorisation en attente.
- **Retour arrière.** Garder la version précédente et une copie de l’état avant migration. Si le nouveau lancement échoue, permettre de restaurer l’application et ses données compatibles. Les fichiers des dépôts et les comptes CLI restent intacts.
- **CLI.** Garder une commande distincte par outil. Vérifier sa provenance et son utilisation dans toutes les fenêtres avant de lancer une mise à jour. Relire la version après installation et afficher le résultat. Prévoir une explication pour les installations gérées par un autre logiciel.

**Validation proposée.** Sur deux profils Windows dont un nom contient espaces et accents, tester installation neuve, mise à niveau avec deux fenêtres, interruption du téléchargement, paquet invalide, démarrage raté, retour arrière et désinstallation. Vérifier les raccourcis, fils, profils et brouillons après chaque étape. Un test local avec des clés de développement ne valide pas une publication signée.

## 4. Comparaison avec VS Code

**Question à trancher.** Pour le même travail, combien de mémoire et de temps coûte chaque fenêtre supplémentaire, puis chaque conversation active ? Le [relevé historique de SVLight](../README.md#mémoire) ne permet pas à lui seul de chiffrer un avantage sur VS Code.

### 4.1 Scénarios

| Série | Charge identique à reproduire | Ce qu’on mesure |
| --- | --- | --- |
| A | Une fenêtre, un dépôt, même fichier, terminal fermé, agents arrêtés | Coût de base, délai avant la première frappe |
| B | 1, 3 puis 5 fenêtres sur des dépôts distincts, un seul projet avec Codex actif | Coût des projets ouverts pour consultation |
| C | Une fenêtre, 1, 5 puis 10 conversations Codex simultanément en activité | Coût des conversations, latence de frappe et de bascule |
| D | 5 fenêtres avec 2 conversations chacune, puis 1 fenêtre avec 10 | Effet de la répartition à charge totale constante |
| E | Même fichier volumineux, sortie terminal, recherche, défilement et revue d’un même diff | Fluidité en usage interactif |
| F | Arrêt des agents, fermeture des panneaux puis des fenêtres secondaires | Mémoire et processus restants après 1 et 5 minutes |

Publier séparément une configuration minimale et une configuration de travail habituelle. Relever les extensions actives, les versions des outils et les différences de fonctionnement. Si un éditeur ne permet pas la même charge ou si les sessions ne travaillent pas toutes en même temps, signaler le cas comme **non comparable**. Ne jamais assimiler dix onglets ouverts à dix tours actifs.

### 4.2 Protocole à fixer avant le premier résultat

1. Utiliser le même PC, le même mode d’alimentation, les mêmes réglages d’affichage, la même révision des fichiers et des profils d’essai indépendants. Distinguer premier démarrage et profil déjà initialisé. Contrôler le nombre de fenêtres visibles et celle qui a le focus.
2. Alterner l’ordre SVLight puis VS Code et l’ordre inverse, sur au moins six paires de passages par scénario. Conserver les échecs et leur motif. Réserver les variantes naturellement coûteuses à une série explicitement identifiée.
3. Employer le même générateur de réponses déterministes lorsqu’il est branchable des deux côtés. Vérifier séparément la charge réelle avec le même modèle, le même effort, la même tâche et un budget convenu. Si seule une intégration accepte le simulateur, ses chiffres restent des mesures internes.
4. Échantillonner une fois par seconde. Relever la mémoire privée résidente, la mémoire privée engagée, le CPU, les processus et les ressources graphiques. Attribuer une seule fois les processus partagés. Distinguer éditeur, moteur graphique, extensions, terminaux et CLI. Ne pas additionner la mémoire GPU à la mémoire physique.
5. Mesurer le démarrage jusqu’au premier caractère affiché, le temps entre frappe et affichage, le changement de fil et le retour à l’éditeur. Consigner médiane et étendue entre passages, 95e percentile des nombreuses interactions de chaque passage, pics mémoire et valeurs stabilisées à 30 et 120 secondes.

**Livrable.** Un script de mesure, les données brutes anonymisées, une fiche de configuration et un tableau par scénario. Calculer le gain relatif sur les paires comparables uniquement. Si l’écart est du même ordre que la variabilité des passages, publier « résultat non concluant ». Une consommation supérieure doit rester visible.

## 5. Endurance

La première campagne utilise des agents simulés dans des dossiers jetables. Une seconde campagne plus courte vérifie les vrais adaptateurs. Les essais sur comptes payants exigent un budget et une limite de durée définis avant le lancement.

### 5.1 Monter en charge par paliers

| Palier | Configuration | But |
| --- | --- | --- |
| 20 minutes | 2 fils puis 10, nombre de messages connu, plusieurs changements d’onglet | Détecter vite une perte, un doublon ou une fuite de processus |
| 2 heures | 10 fils Codex, puis une série mixte avec 2 fils de chaque outil | Distinguer les problèmes d’un adaptateur de ceux du gestionnaire commun |
| 8 heures | 1 coordinateur et 9 exécutants. Les 10 emplacements sont occupés. Déclencher une relecture à la sixième heure. | Valider la charge continue, la saturation et les rôles |
| 24 heures | Même scénario sur la version candidate, avec veille, reprise et fermetures contrôlées | Confirmer la stabilité dans la durée et les relances périodiques |

Vérifier séparément le coût des actions IA ponctuelles, dont le relecteur. Si une action exige une place indisponible, la mettre en attente de façon visible. Une onzième conversation doit être refusée proprement dans la fenêtre pleine. Un fil dans une deuxième fenêtre doit rester possible.

### 5.2 Déroulé d’une nuit de huit heures

Prévoir deux nuits distinctes. La première maintient la charge pendant huit heures sans redémarrage pour mesurer la dérive. La seconde suit le programme ci-dessous pour vérifier la résistance aux incidents. Utiliser les mêmes données initiales et la même version de SVLight.

| Heure de l’essai | Événement provoqué | Vérification |
| --- | --- | --- |
| H+0 | Ouvrir les dix fils, alterner texte, tableaux, commandes et pièces jointes fictives | Chaque fil restitue sa propre réponse. Lire plus haut pendant l’écriture reste possible. |
| H+1 | Un agent lance un calcul silencieux de deux heures. Un autre lui envoie trois messages. | Aucun réveil concurrent. Les trois messages restent visibles en file et arrivent après le tour. |
| H+2 | Arrêter brutalement une autre CLI après acceptation, puis simuler une connexion expirée | Alerte rapide, reprise du bon fil, aucune seconde exécution automatique de la tâche ambiguë |
| H+3 | Deux fils modifient des fichiers distincts. Un troisième touche un fichier avec un brouillon local. | Modifications détectées, brouillon préservé, aucune attribution arbitraire du diff |
| H+4 | Mettre en veille, réveiller, fermer une fenêtre, puis redémarrer l’application pendant un envoi | État reconstitué et rapprochement des journaux. Aucun rattrapage en rafale. |
| H+5 | Réviser deux fois une question, en retirer une autre et répondre en parallèle depuis une seconde fenêtre | Une seule décision pour la bonne version. Les autres travaux indépendants continuent. |
| H+6 | Échéance du relecteur pendant une décision ouverte, avec **Tâches auto** activé | Un seul avis. Le coordinateur reste en charge. La tâche issue de la revue attend une validation. |
| H+7 | Provoquer des relais répétés entre deux fils et demander la fermeture d’un fil occupé | Seule la paire concernée ralentit. Le fil occupé est conservé. |
| H+8 | Arrêter les agents, fermer les fenêtres, rapprocher les messages et mesurer après cinq minutes | Tous les identifiants sont expliqués, aucun processus enfant orphelin et aucune commande inattendue. |

### 5.3 Critères de sortie proposés

| Critère | Seuil à vérifier |
| --- | --- |
| Intégrité | Aucune perte silencieuse, double exécution automatique, décision appliquée au mauvais fil ou écriture sur un brouillon |
| Pannes | Aucun plantage spontané. Arrêt de processus détecté en moins de 10 s hors veille. Aucune relance d’un tour seulement silencieux. |
| Lisibilité | Au retour sur le projet, identifier en moins de 30 s les tâches terminées, bloquées et en attente de décision |
| Réactivité | Sur la machine de référence, 95 % des frappes visibles en moins de 100 ms et des bascules vers un fil déjà chargé en moins de 250 ms |
| Ressources | À charge identique, comparer les médianes de mémoire privée entre H+1 et H+1 h 15 puis entre H+7 et H+7 h 15 sur la nuit sans interruption. Examiner toute hausse supérieure à 10 % avant validation. |
| Installation | Aucune interruption imposée à un tour actif. Le retour à la version précédente restaure l’état de test. |

**Décision de publication.** Bloquer la bêta en cas de perte de données, mauvaise attribution, déclenchement sans autorisation, échec de reprise sans recours ou mise à jour impossible à restaurer. Pour les autres écarts, documenter la gravité, le responsable, le contournement et le prochain essai. Exiger deux nuits réussies sur la même version candidate. Garder la campagne de 24 heures comme confirmation avant diffusion plus large.

## Les trois premiers lots à ouvrir

| Lot | Responsable proposé | Livrable de la première itération |
| --- | --- | --- |
| Clic droit | Interface | Tests des zones confirmées, menu de saisie, menus des espaces vides et des diffs, maintien des actions terminal et éditeur |
| Reprise | Cœur Rust et gestion des conversations | Reproduction 6 + 6, coupure avant et après acceptation, comparaison des identifiants et correctif ciblé |
| Mesures | Tests et performances | Générateur de trafic, premier scénario à deux fils, relevé de référence à un puis cinq projets et rapport des écarts |

Ces lots peuvent avancer en parallèle. Le responsable de l’intégration valide le protocole de mesure avant les optimisations, rassemble les résultats et décide si la version candidate peut passer à l’étape suivante.
