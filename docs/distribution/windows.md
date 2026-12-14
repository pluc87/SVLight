# Distribution Windows de SVLight

## Fabriquer un paquet d’essai

Le workflow manuel **Windows distribution candidate** fabrique un installateur Windows x64, un exécutable portable et une archive d’exemple. Il dépose le tout dans les artefacts Actions pendant sept jours. Le tag facultatif doit désigner le commit sélectionné et correspondre aux versions de npm, Cargo et Tauri.

Sur Windows x64, avec les outils de compilation de SVLight, PowerShell 7, Git et NSIS 3.11, partir d’un dossier de sortie libre. Fournir l’exécutable construit pour ce checkout. Le champ `checkoutCommit` consigne le commit extrait. Le script accepte un binaire fourni localement et son empreinte seule ne prouve pas sa provenance.

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run desktop:build
./tools/distribution/build-windows.ps1 -Binary src-tauri/target/release/svlight.exe `
  -OutputDirectory (Join-Path $env:LOCALAPPDATA 'Temp/SVLight-candidate')
```

`-MakeNsis` accepte le chemin de `makensis.exe` si le compilateur est hors du `PATH`. `SHA256SUMS.txt` permet de vérifier l’intégrité du transfert. Pour authentifier un paquet, il faut une valeur attendue reçue par un canal de confiance et une signature vérifiée, comme décrit dans [les mises à jour](updates.md).

## Installer et désinstaller

1. Vérifier le paquet et fermer normalement les fenêtres SVLight après avoir terminé les tâches actives.
2. Ouvrir `SVLight-<version>-windows-x64-setup.exe` sous le compte qui utilisera SVLight. Le dossier d’installation est `%LOCALAPPDATA%\Programs\SVLight`. L’entrée **SVLight** se trouve dans le menu Démarrer. Cocher **Raccourci Bureau** si souhaité. Les raccourcis ciblent le même exécutable à chaque installation.
3. Si WebView2 Evergreen est absent, l’installateur propose d’ouvrir la page Microsoft. Installer le runtime qui convient au poste, puis relancer l’installation. En mode silencieux, l’absence du runtime donne le code 2. [Distribution de WebView2 Evergreen](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution#detect-if-a-suitable-webview2-runtime-is-already-installed)
4. Ouvrir un dossier depuis SVLight, ou extraire `Exemple-SVLight.zip` dans un dossier de travail et ouvrir `Planning`. L’exemple contient les fichiers du dernier commit généré à la fabrication. Git est requis pour en faire un dépôt et Node.js pour lancer `node --test`. L’ouverture et la lecture des fichiers fonctionnent avec SVLight et WebView2.
5. Pour désinstaller, fermer SVLight puis utiliser **Paramètres Windows → Applications → Applications installées → SVLight**. L’installateur supprime ses fichiers, raccourcis et son entrée de désinstallation. Les profils et données restent sous `%LOCALAPPDATA%\com.vslight.desktop`, ou dans le chemin défini par `VSLIGHT_DATA_DIR`. Le runtime WebView2 est partagé.

Le mode portable consiste à lancer `svlight.exe` depuis le dossier extrait. Il utilise par défaut le même dossier de données que la version installée. Pour un essai isolé, définir `VSLIGHT_DATA_DIR` sur un dossier d’essai avant de lancer SVLight.

## Recette sur VM Windows jetable

Utiliser deux comptes standard, dont un avec espaces et accents dans le profil. Garder un instantané de la VM avant l’essai. Tester la même architecture que l’artefact.

| Cas | Observation attendue |
| --- | --- |
| WebView2 absent, puis installé | Lien Microsoft dans l’assistant, code 2 avec `/S`, succès après installation d’Evergreen |
| Poste vierge avec WebView2 | SVLight ouvre l’exemple avec un compte standard, sans Node.js, Rust, Git, VS Code ni CLI. L’entrée dans Applications installées appartient à ce compte. |
| Mise à niveau N → N+1 | Les raccourcis ciblent `svlight.exe` pour les paquets de test, ou `svlight-launcher.exe` pour les éditions avec mises à jour signées. Comparer la version et l’empreinte au paquet retenu. |
| Exécutable installé occupé | Essayer mise à niveau et désinstallation pendant un tour. Vérifier le refus, la durée de vie du processus et l’empreinte de l’ancien binaire. |
| Désinstallation puis réinstallation | Les raccourcis et l’entrée Windows disparaissent à la désinstallation. Une sentinelle profil puis les vrais brouillons et fils sont retrouvés à la réinstallation. Vérifier séparément le deuxième compte. |
| Échec de copie ou d’écriture | Observer le code de sortie et l’état des raccourcis. Corriger la cause et relancer l’installateur. |

Le premier lancement intégré, l’authentification des agents et la récupération après échec de mise à jour font partie de la recette des [mises à jour signées](updates.md).
