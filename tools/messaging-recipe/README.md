# Recette Windows des interruptions de remise

Pour vérifier uniquement les décisions, lancer `./tools/messaging-recipe/run.ps1 -Provider decisions`. Un coordinateur Claude simulé émet cinq questions et deux demandes de fermeture. Dans la seconde fenêtre, panneau des agents masqué, le test ouvre les sept décisions depuis la barre d’état, vérifie leur ordre et leurs identifiants, puis répond à la troisième question. Il contrôle que le coordinateur reçoit une seule réponse liée à cette question et que les six demandes restantes survivent au nettoyage de l’historique.

Depuis le dépôt, dans PowerShell avec les outils de build de SVLight et WebView2 disponibles, exécuter `./tools/messaging-recipe/run.ps1`. Pour limiter un passage à un fournisseur, utiliser `./tools/messaging-recipe/run.ps1 -Provider zcode`.

Le pilote construit une copie temporaire de SVLight, avec un canal local de pilotage réservé à ce binaire. Les opérations du banc passent par les vraies fenêtres Tauri, le front et la route `threads/store`. La copie, les profils, les journaux et la matrice JSON se trouvent dans le dossier `RECETTE=` affiché par le script. Les simulateurs utilisent les modules standard de Node et communiquent par l’entrée et la sortie standard. WebView2 doit pouvoir démarrer ses processus dans ce dossier temporaire.

Pour chaque fournisseur, le banc ouvre deux fenêtres sur un même dossier jetable et réalise les scénarios suivants.

1. Réserver une tentative en bloquant la prise de son verrou de remise. Couper SVLight quand la réservation est sur disque et que la CLI a reçu zéro message. Au redémarrage, attendre une exécution du même message avec un nouvel identifiant de tentative.
2. Envoyer un deuxième message dans la même session. Après son acceptation par le simulateur, émettre l’accusé du tour précédent. Le journal doit rester en cours de soumission, sans réponse ni nouvel accusé. Pour Claude, Vibe et OpenCode le simulateur répète la réponse JSON-RPC avec l’ancien identifiant de requête. Pour ZCode il répète l’événement final avec l’ancien `turnId`.
3. Couper SVLight avant le résultat du deuxième message. Au redémarrage, vérifier dans l’autre fenêtre que le message, le destinataire et la tentative sont conservés, puis vérifier l’affichage « Remise à vérifier ». Observer pendant douze secondes et confirmer que le simulateur n’a reçu ni exécuté le message une seconde fois.

Le résultat est écrit dans `matrix.json`. Les cas en erreur conservent les événements observés et donnent un code de sortie non nul. Aucune conversation existante et aucun compte fournisseur ne sont utilisés.

## Historique Codex

`./tools/messaging-recipe/run.ps1 -Provider codex-history` exécute seulement le scénario d’historique. Pour compléter une matrice existante en gardant exactement le même binaire, utiliser `node tools/messaging-recipe/run.mjs <binaire-de-recette> <dossier-de-recette> codex-history`. Les résultats des autres fournisseurs restent dans la matrice.

Le simulateur fournit trois cas distincts. Un fil absent doit afficher « Fil introuvable » et expliquer que le message reste dans le journal. Le fil témoin reste en place. Pour le deuxième cas, le fil existe, mais son historique renvoie une erreur temporaire au premier chargement. Le banc clique sur « Réessayer l’historique » et vérifie que le contenu apparaît et que l’erreur disparaît. Le troisième cas affiche « Historique incomplet ». Le banc charge la suite avec « Messages précédents ». Seul le fil demandé peut s’ouvrir dans les deux derniers cas.

Le banc vérifie que les trois remises restent consultables avec leur contenu et leur tentative d’origine, que leur état reste « Remise à vérifier » et qu’aucune création de fil ou soumission de prompt ne se produit pendant le scénario.
