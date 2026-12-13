# SVLight

**Un éditeur de code Windows pour travailler avec plusieurs agents, Git et un terminal dans la même fenêtre.**

Ouvrez un projet, reprenez vos fils Codex ou Claude Code et relisez leurs changements à côté du code. SVLight s’appuie sur les CLI que vous utilisez déjà. Chaque fenêtre démarre les agents dont elle a besoin.

[**Télécharger SVLight**](https://github.com/pluc87/SVLight/releases) · [Guide d’utilisation et compilation](docs/guide.md) · [Licence AGPL-3.0-or-later](LICENSE)

![SVLight sous Windows avec l’explorateur, un fichier JavaScript et une conversation Codex](docs/screenshots/editor-codex.png)

## Ce que vous pouvez faire

| Quand vous voulez… | Dans SVLight |
| --- | --- |
| Travailler avec plusieurs agents | Ouvrez Codex, Claude Code, Mistral Vibe, OpenCode ou ZCode côte à côte. Retrouvez les fils ouverts après redémarrage. |
| Répartir un chantier | Reliez les fils, désignez un coordinateur et répondez aux arbitrages dans **Décisions**. Un relecteur périodique peut challenger le plan pendant que le coordinateur suit les travaux. |
| Relire des changements | Parcourez les commits et PR, comparez deux versions d’une PR et ouvrez un bloc du diff depuis un constat. Conservez plusieurs synthèses et confrontez celles de deux agents. |
| Garder le projet sous les yeux | Choisissez un dépôt dans un dossier multi-dépôts. Retrouvez son arborescence et ses diffs. L’éditeur prend aussi en charge Markdown, Mermaid, LSP et les notebooks Jupyter. |

![Panneau Fils liés avec le coordinateur et le relecteur de mission configuré](docs/screenshots/mission-reviewer.png)

Les captures montrent un projet et des conversations de démonstration.

## Démarrer

1. Téléchargez `svlight.exe` depuis [les publications GitHub](https://github.com/pluc87/SVLight/releases) et comparez son SHA-256 à `SHA256SUMS.txt`. Le binaire Windows est fourni sans signature.
2. Ouvrez un dossier. Le mode restreint permet de lire et modifier les fichiers. Validez la confiance du dossier pour utiliser Git, le terminal ou les agents.
3. Démarrez un agent depuis son onglet. **Compte et profil** donne accès aux installations officielles. Chaque CLI utilise sa propre connexion. Les revues de PR GitHub utilisent `gh`.

### Compiler depuis les sources

Sur Windows, installez Node.js, Rust, les outils de compilation Visual Studio et WebView2, puis lancez depuis la racine du dépôt.

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run desktop:build
& .\src-tauri\target\release\svlight.exe
```

Le [guide](docs/guide.md) couvre la connexion des agents, Claude ACP, les notebooks, le LSP et les mesures de mémoire. Le cœur utilise Rust et Tauri 2. La fenêtre utilise WebView2 sous Windows.

## Licence

SVLight est distribué sous [GNU AGPL v3 ou ultérieure](LICENSE). Les CLI et dépendances gardent leurs propres licences.
