# Mises à jour de SVLight sous Windows

La version portable et les paquets non signés produits par le workflow manuel se mettent à jour manuellement. L’édition installée avec le lanceur utilise GitHub Releases. La signature de mise à jour est indépendante d’Authenticode et ne supprime pas les avertissements SmartScreen. Les mises à jour des CLI restent indépendantes dans **Compte et profil**.

## Ce que voit l’utilisateur

Dans **Compte et profil**, la version de SVLight apparaît au-dessus de **Recherche des mises à jour**. En mode **Automatique** (par défaut), la première ouverture d’un dossier de confiance déclenche une recherche en arrière-plan. **Me demander** affiche une invitation avant la recherche. **Manuel** attend un clic sur **Rechercher les mises à jour**. Les fenêtres du même processus partagent la réponse. Les actions passent par la commande existante `desktop_request`. Un dossier en mode restreint ne peut ni lancer le téléchargement, ni programmer l’installation.

- **Installer à la fermeture** attend que vous fermiez les fenêtres vous-même. Chaque fenêtre enregistre sa disposition et ses conversations avant la fermeture. Une fenêtre perdue, un travail encore actif ou une sauvegarde refusée empêche le transfert au lanceur.
- **Plus tard** mémorise le report de cette version pour ce compte Windows. Le contrôle réapparaît pour une version ultérieure.
- Une autre instance encore ouverte empêche le remplacement. Une opération reportée pourra être proposée à une prochaine ouverture. Après un incident, consulter `%LOCALAPPDATA%\com.vslight.desktop-maintenance` et son journal, ainsi que `last-error` si présent.

## Préparer une édition signée

Le canal par défaut est [la dernière version stable de SVLight](https://github.com/pluc87/SVLight/releases/latest). GitHub fournit le HTTPS. Aucune clé privée ni aucun jeton GitHub ne sont nécessaires côté utilisateur.

### Signature locale

La clé privée RSA 3072 est conservée dans le magasin personnel Windows du responsable des publications, sous `CN=SVLight OTA 2026`. Seul le module public en base64 figure dans `src-tauri/src/update-public-key.txt` (exposant 65537). Avant la première diffusion, sauvegarder la clé privée depuis **certmgr.msc → Personnel → Certificats → Toutes les tâches → Exporter** dans un PFX protégé par un mot de passe fort, hors du dépôt et hors ligne. Vérifier la restauration sur un poste de signature isolé. Si la clé est perdue, un nouvel installateur sera nécessaire. Ne jamais importer ce certificat dans les autorités racines.

Sur le poste de signature, avec PowerShell 7 et NSIS 3.11, partir du commit de publication vérifié. Compiler puis signer uniquement le binaire issu de cette compilation.

```powershell
npm.cmd run desktop:build
if ($LASTEXITCODE) { throw 'Compilation échouée' }
./tools/distribution/build-windows.ps1 -Binary src-tauri/target/release/svlight.exe -OutputDirectory .vslight-state/release -SignUpdate -MakeNsis "$env:LOCALAPPDATA/tauri/NSIS/makensis.exe"
```

Le dossier de sortie doit être neuf. Sans `-SignUpdate`, le workflow produit toujours un paquet d’essai manuel. Avec cette option le script signe la copie, contrôle la signature puis construit l’installateur avec lanceur. La signature RSA PKCS#1 v1.5 sur SHA-256 occupe les 384 derniers octets du fichier et couvre tous les octets précédents. Ne pas modifier le fichier après signature.

### Mise en ligne et migration

1. Préparer une release GitHub en brouillon sur le tag `vX.Y.Z` du commit vérifié. Joindre `version.txt`, `svlight.exe` signé, l’installateur et `SHA256SUMS.txt` du même dossier. Le premier installateur doit être obtenu auprès d’une source fiable. Sa signature Windows reste indépendante.
2. Après validation, publier comme dernière version stable. Le client lit `version.txt` puis `svlight.exe` sous `https://github.com/pluc87/SVLight/releases/latest/download`. Les redirections sont limitées à GitHub et ses hôtes de fichiers HTTPS. Une incohérence entre deux publications bloque l’offre.
3. Le numéro annoncé sert à la découverte. Le produit, la version strictement supérieure et l’architecture x64 sont contrôlés sur le fichier signé (128 Mio maximum). Le lanceur vérifie à nouveau les fichiers avant remplacement. Utiliser les raccourcis de l’installateur. Les anciennes installations sans lanceur nécessitent une installation manuelle initiale.
4. Pour changer de domaine, compiler une version de transition avec `SVLIGHT_UPDATE_BASE_URL` pointant sur un répertoire HTTPS servant directement les deux mêmes fichiers. La signer avec la même clé et la publier sur GitHub. Conserver cette version sur GitHub pour les anciens clients. La nouvelle adresse prend effet au lancement suivant. Le changement de clé du lanceur nécessite une réinstallation.

## Fermeture et restauration

L’installateur configuré place un lanceur stable à côté de l’application. Celui-ci attend la sortie normale de l’application et le fichier de demande produit lors de la fermeture. Il prend ensuite un verrou exclusif et vérifie de nouveau le binaire courant et le candidat. Une copie de secours et un journal atomique précèdent le remplacement. Le lanceur n’accepte aucun chemin d’exécutable fourni par la WebView.

Un premier démarrage invisible utilise un dossier de données jetable. Le lanceur attend au maximum 45 secondes un accusé issu de cette instance après l’initialisation de l’interface. Une sortie prématurée ou un accusé absent ramène le binaire précédent. Une opération interrompue est reprise à l’ouverture suivante. Le profil de travail reste fermé durant cette sonde.

Ce contrôle ne teste pas la migration des données personnelles. Le retour arrière automatique couvre l’exécutable pendant la sonde. La version affichée dans les applications installées de Windows correspond au dernier installateur NSIS. Le lanceur, l’exemple et le désinstalleur sont mis à jour par ce dernier.

## Validation avant diffusion

Les tests Rust du projet couvrent la coordination des fenêtres, l’exclusion entre processus, les écritures interrompues, les reports et la restauration avec des exécutables factices. Le test de notification se lance avec `node --test ui/update-notification.test.js`.

Avant ouverture publique, vérifier sur une VM jetable une mise à niveau signée complète, le rejet d’un mauvais signataire, le refus d’un fichier altéré, le redémarrage après interruption et la conservation des profils. Vérifier également l’installation et la désinstallation avec un compte standard et l’absence de WebView2.
