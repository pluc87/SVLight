# Mémoire privée engagée sur Windows

Un banc reproductible (`tools/bench/`, protocole dans `docs/bench/protocole.md`,
référence figée au commit `594439a`) compare SVLight et VS Code 1.150.0 sur la
même machine, avec des profils temporaires et des dépôts synthétiques
déterministes. Échantillonnage à fréquence variable, avec une cible de 1 Hz, de l'arbre de processus complet (chaque
processus compté une fois) : mémoire privée engagée (`PrivateBytes`) et
résidente privée (`WorkingSetPrivate`), CPU, fenêtres réellement ouvertes
(`EnumWindows`), démarrage jusqu'à la première fenêtre.

Résultats médians après stabilisation, 6 paires alternées SVLight/VS Code.
Les médianes sont calculées sur la fenêtre de stabilisation définie par les
horodatages réels (dernier 40 % de la durée réelle de chaque passage, voir
`docs/bench/resultats/analyse-temporelle.md`) ; la dispersion min-max entre
passages est indiquée entre parenthèses :

| Charge | SVLight | VS Code | Rapport SVLight/VS Code |
| --- | ---: | ---: | ---: |
| 1 fenêtre, profils isolés | 208,7 Mio engagés (207,0-212,3) | 1245,5 Mio (1223,0-1277,9) | 0,17 |
| 3 fenêtres, profils isolés | 628,5 Mio (624,4-633,1) | 3836,2 Mio (3738,7-10573,5) | 0,16 |
| 5 fenêtres, profils isolés | 1046,6 Mio (1045,9-1053,8) | 6488,0 Mio (6090,9-6742,2) | 0,16 |

En profils isolés, chaque fenêtre ouvrait son propre projet (repo1..repoN) des
deux côtés : c'est la base « multi-projets à charge identique » de ce tableau.
(Le max à 3 fenêtres côté VS Code, 10573,5 Mio, est un passage aberrant conservé
tel quel ; il élargit la dispersion sans changer l'ordre de grandeur.)

| Charge | SVLight | VS Code | Rapport SVLight/VS Code |
| --- | ---: | ---: | ---: |
| 1 fenêtre, profil partagé | 208,4 Mio engagés (207,0-210,6) | 1257,7 Mio (1211,8-1377,3) | 0,17 |
| 3 fenêtres, profil partagé | 339,7 Mio (333,7-353,8) | 2456,7 Mio (2408,6-2507,8) | 0,14 |
| 5 fenêtres, profil partagé | 467,6 Mio (465,7-472,7) | 3698,0 Mio (3633,6-3906,7) | 0,13 |

Les trois dernières lignes décrivent des charges différentes. Avec le profil partagé, SVLight affiche le même dépôt dans toutes les fenêtres et VS Code affiche plusieurs dépôts. Ces lignes ne permettent aucune conclusion sur le coût comparé de plusieurs projets.

Les agents sont arrêtés dans les deux séries. L’éditeur, les extensions installées, les processus des CLI, la taille et la nature des projets changent la consommation observée. La latence de frappe reste à mesurer.

Les fichiers `totals.csv` publiés contiennent les mesures agrégées par instant. Les traces détaillées des pilotes, les titres et les chemins des profils restent locaux. Pour recalculer la [série temporelle](resultats/analyse-temporelle.csv), exécuter `node tools/bench/analyse-temporelle.mjs` depuis la racine. Cette commande lit les relevés existants sans lancer les éditeurs.
