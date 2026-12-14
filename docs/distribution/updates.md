# Mises à jour de SVLight sous Windows

La version portable et les paquets non signés produits par le workflow manuel se mettent à jour manuellement. Aucun serveur de publication ni certificat de production n’est configuré dans ce dépôt. Les mises à jour des CLI restent indépendantes dans **Compte et profil**.

## Ce que voit l’utilisateur

Dans une édition installée avec le canal stable configuré, la première ouverture d’un dossier de confiance déclenche une recherche en arrière-plan. Les fenêtres du même processus partagent la réponse. Les actions passent par la commande existante `desktop_request`. Un dossier en mode restreint ne peut ni lancer le téléchargement, ni programmer l’installation.

- **Installer à la fermeture** attend que vous fermiez les fenêtres vous-même. Chaque fenêtre enregistre sa disposition et ses conversations avant la fermeture. Une fenêtre perdue, un travail encore actif ou une sauvegarde refusée empêche le transfert au lanceur.
- **Plus tard** mémorise le report de cette version pour ce compte Windows. Le contrôle réapparaît pour une version ultérieure.
- Une autre instance encore ouverte empêche le remplacement. Une opération reportée pourra être proposée à une prochaine ouverture. Après un incident, consulter `%LOCALAPPDATA%\com.vslight.desktop-maintenance` et son journal, ainsi que `last-error` si présent.

## Préparer une édition signée

La fabrication de l’installateur est décrite dans [Distribution Windows](windows.md). Pour un canal de test privé, définir les deux variables **avant la compilation Rust** et les conserver pendant le conditionnement.

| Variable | Contenu |
| --- | --- |
| `SVLIGHT_UPDATE_BASE_URL` | URL HTTPS fixe du dossier du canal stable, sans paramètres ni redirection |
| `SVLIGHT_UPDATE_CERT_SHA256` | SHA-256 du certificat public Authenticode de l’éditeur au format DER, 64 chiffres hexadécimaux sans séparateurs |

1. Compiler l’application x64, puis signer et horodater son exécutable avec le certificat choisi. Les clés privées restent dans le service de signature.
2. Exécuter `tools/distribution/build-windows.ps1`. Avec ces variables, il vérifie le binaire avant d’inclure le lanceur. Signer et horodater aussi l’installateur final, puis recalculer les empreintes des fichiers signés.
3. Publier le binaire signé sous `<version>/svlight.exe` puis publier `version.txt` contenant uniquement le numéro stable, par exemple `0.4.1`. Le serveur doit répondre directement. Le fichier texte sert seulement à la découverte. La version effective provient des ressources du binaire signé.
4. Utiliser les raccourcis créés par l’installateur. Un démarrage direct de `svlight.exe` ou un profil isolé avec `VSLIGHT_DATA_DIR` ne déclenche pas la mise à jour automatique.

Le téléchargement est limité à 128 Mio et utilise le PowerShell système sans profil. Le contrôle exige un PE x64, le produit SVLight, une version stable strictement supérieure, une signature Authenticode valide et horodatée et le certificat prévu à la compilation. L’empreinte du fichier vérifié identifie l’offre affichée. Un changement de certificat ou de lanceur nécessite actuellement un nouvel installateur. Le canal ne gère ni métadonnées signées séparément ni rotation automatique de clé.

## Fermeture et restauration

L’installateur configuré place un lanceur stable à côté de l’application. Celui-ci attend la sortie normale de l’application et le fichier de demande produit lors de la fermeture. Il prend ensuite un verrou exclusif et vérifie de nouveau le binaire courant et le candidat. Une copie de secours et un journal atomique précèdent le remplacement. Le lanceur n’accepte aucun chemin d’exécutable fourni par la WebView.

Un premier démarrage invisible utilise un dossier de données jetable. Le lanceur attend au maximum 45 secondes un accusé issu de cette instance après l’initialisation de l’interface. Une sortie prématurée ou un accusé absent ramène le binaire précédent. Une opération interrompue est reprise à l’ouverture suivante. Le profil de travail reste fermé durant cette sonde.

Ce contrôle ne teste pas la migration des données personnelles. Le retour arrière automatique couvre l’exécutable pendant la sonde. La version affichée dans les applications installées de Windows correspond au dernier installateur NSIS. Le lanceur, l’exemple et le désinstalleur sont mis à jour par ce dernier.

## Validation avant diffusion

Les tests Rust du projet couvrent la coordination des fenêtres, l’exclusion entre processus, les écritures interrompues, les reports et la restauration avec des exécutables factices. Le test de notification se lance avec `node --test ui/update-notification.test.js`.

Avant ouverture publique, vérifier sur une VM jetable une mise à niveau signée complète, le rejet d’un mauvais signataire, le refus d’un fichier altéré, le redémarrage après interruption et la conservation des profils. Vérifier également l’installation et la désinstallation avec un compte standard et l’absence de WebView2.
