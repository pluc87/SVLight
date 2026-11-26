# AGENTS.md

Consignes pour les agents qui modifient SVLight : Tauri 2, cœur Rust dans `src-tauri/`, interface en JavaScript sans framework dans `ui/`, assemblée par esbuild dans `dist/`.

## Vérifier avant de rendre la main

```powershell
npm.cmd run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --features custom-protocol -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml --locked --features custom-protocol
```

Une modification de dépendance passe aussi `npm audit --omit=dev --audit-level=high` et `cargo audit --file src-tauri/Cargo.lock`, comme la CI (`.github/workflows/check.yml`).

## IPC : une seule commande, des routes

- Le front n'appelle qu'une commande : `desktop_request(route, params, body)`, via `api()` dans `ui/app.js`. Le routage se fait dans `Desktop::request` (`main.rs`), puis `runtime_routes.rs` ou `Workspace::request`.
- **Ne pas ajouter de `#[tauri::command]`.** Ajouter une route. Si une nouvelle commande est vraiment nécessaire, la déclarer dans `build.rs` (`AppManifest::commands`) et l'autoriser dans `capabilities/main.json`.
- **Toute nouvelle route doit être déclarée dans `ipc::authorize`** :
  - dans la liste `read` si elle est sûre en mode restreint (lecture et édition locale seulement) ;
  - sinon dans la partie `privileged`, qui exige un dossier de confiance. C'est le cas de tout ce qui lance un processus, touche à Git, au réseau ou envoie du contenu à un modèle.
  - Ajouter le cas au test `restricted_mode_permits_editor_operations_only`. Une route inconnue doit rester refusée.
- Le backend pousse vers le front avec `emit(window, json!({"type": ...}))`, sur l'unique événement `vslight-event`, ciblé sur la fenêtre. Pas de diffusion globale (`app.emit`), car chaque fenêtre a son dossier, son profil et ses processus.
- Les réponses et erreurs sont des `Result<Value, String>`. Les messages d'erreur sont des phrases courtes en français, destinées à l'utilisateur.

## Permissions et sécurité

- **Capabilities minimales.** Ne pas ajouter les plugins `shell`, `fs`, `http` ou `opener` côté front. Les fichiers passent par `Workspace`, qui confine les chemins au dossier (`local_path`, `relative`, `watch_path`) et bloque `.git` et les dossiers d'état.
- Tout chemin venant du front est relatif, avec des `/`. Le résoudre via `Workspace`, jamais avec `root.join(name)` directement. Canonicaliser avec `dunce`.
- Garder la CSP de `tauri.conf.json` : pas de ressource distante, pas de script inline, pas d'`eval`. Les ressources sont copiées dans `dist/` par `ui/build.js`.
- Le contenu venant d'un agent, d'un fichier ou d'un terminal s'insère avec `textContent` ou les helpers de `ui/dom.js`. Le seul `innerHTML` autorisé est la sortie de micromark dans `ui/markdown.js`. Ne jamais y activer `allowDangerousHtml`.
- Ne pas élargir le mode restreint sans raison explicite. Retirer la confiance doit arrêter les agents et terminaux du dossier.

## Threads, verrous et processus

- `desktop_request` s'exécute dans `spawn_blocking`. Relâcher le verrou `WindowState` (`drop(state)`) avant toute opération longue : Git, recherche, lecture de gros fichiers, démarrage d'un agent.
- Ne jamais bloquer la boucle d'événements de la WebView dans `on_window_event` ou un callback de fenêtre. Déporter le nettoyage dans un thread, comme pour `WindowEvent::Destroyed`.
- **Chaque processus enfant est rattaché à un `ProcessJob`** et enregistré dans l'état de sa fenêtre, pour être tué à la fermeture de la fenêtre, au changement de profil ou au retrait de confiance. Aucun processus orphelin.
- Lancer les processus en arrière-plan sans console (`CREATE_NO_WINDOW` sous Windows) et chercher les exécutables hors du dossier de travail (`checked_executable`, `cli_for_workspace`).

## Multiplateforme

L'application ne tourne aujourd'hui que sous Windows. Ne pas aggraver la dette :

- Pas de nouvel usage de `std::os::windows`, `windows_sys`, `USERPROFILE`, `APPDATA` ou d'extensions `.exe/.cmd` dans le code métier. Les regrouper derrière `#[cfg(windows)]` dans un module dédié (`process_job.rs`, futur `platform.rs`) avec une fonction au nom neutre.
- Une dépendance utilisée par du code compilé partout va dans `[dependencies]`, pas dans `[target.'cfg(windows)'.dependencies]`. C'est le cas de `notify`, utilisé par `file_watch.rs` : il est à déplacer.
- Côté front, ne pas supposer `\` ni une lettre de lecteur dans les chemins. Gérer `Ctrl` et `Cmd` (`event.ctrlKey || event.metaKey`).
- Penser à WebKitGTK (Linux) et WKWebView (macOS) : pas d'API propre à Chromium ou à WebView2.

## Interface

- Modules ES par fonctionnalité (`git-panel.js`, `terminal-panel.js`, `quick-files.js`…). `app.js` orchestre et ne doit pas regrossir. Une nouvelle vue va dans son propre module.
- Charger à la demande ce qui est lourd (`await import(...)`) : éditeur, terminal, Markdown, worker sémantique. esbuild découpe les morceaux automatiquement.
- Textes : rédiger en français, ajouter la traduction dans `ui/locale-en.js` et utiliser `t()` de `ui/i18n.js`. Une vue qui se redessine écoute `vslight:languagechange`.
- Persister les préférences dans `localStorage` sous une clé préfixée `vslight.` et propre au profil ou au dossier quand c'est pertinent. Toujours protéger les lectures (`try`/`catch`, valeur par défaut).

## Mémoire et performance

La légèreté est un argument du projet (environ 160 Mio au repos). Toute fonctionnalité doit :

- ne rien charger tant qu'elle n'est pas utilisée ;
- borner ce qu'elle garde (1 000 lignes de terminal, 250 blocs Codex en direct, 256 fichiers surveillés…) ;
- libérer ses workers et processus inactifs, comme le moteur sémantique après 45 s.

Si un changement peut peser, mesurer la mémoire privée avant et après, selon la méthode du README.

## Dépendances

- Le moins possible, et avec des versions verrouillées (`--locked`, `npm ci`). Justifier tout ajout.
- L'adaptateur Claude ACP est épinglé dans `tools/claude-acp/package-lock.json`. Pour le mettre à jour : modifier le verrou, auditer, puis `npm run claude:install`.
- Ne pas modifier `src-tauri/permissions/autogenerated/` ni `src-tauri/gen/` : ces fichiers sont générés.
