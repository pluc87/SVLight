// Crée un exemple autonome pour la revue Git du README. Seul le chemin va sur stdout.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(mkdtempSync(join(tmpdir(), "svlight-demo-")), "planning");
mkdirSync(root);
const write = (name, text) => writeFileSync(join(root, name), text);

// Un lancement depuis un hook ou un autre dépôt ne doit pas réutiliser son index.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
function git(...args) {
  execFileSync("git", ["-c", "user.name=Démo SVLight", "-c", "user.email=demo@example.org",
    "-c", "core.hooksPath=.git/demo-hooks", "-c", "core.autocrlf=false", ...args],
    { cwd: root, env, stdio: ["ignore", "ignore", "inherit"] });
}

const original = `// Un créneau par instant, même après un second import.
export function importer(lignes, planning = new Map()) {
  for (const ligne of lignes) {
    const { date, salle } = ligne;
    if (!date || !salle) continue;

    const clé = date.slice(0, 16);
    planning.set(clé, { date, salle });
  }

  return planning;
}

export function créneaux(planning) {
  return [...planning.values()].sort(
    (a, b) => Date.parse(a.date) - Date.parse(b.date)
  );
}
`;

git("init", "--template=", "-b", "main");
write("package.json", '{"type":"module","name":"planning","private":true}\n');
write("README.md", "# Planning de la salle A\n\nLancez `node --test` pour vérifier le dernier commit.\n");
write("octobre.csv", "date,salle\n2026-10-25T02:30:00+02:00,A\n2026-10-25T02:30:00+01:00,A\n");
write("creneaux.js", original);
git("add", ".");
git("commit", "--no-gpg-sign", "-m", "Importer le planning de la salle A");

git("switch", "-q", "-c", "fix/heure-hiver");
write("creneaux.js", original.replace("date.slice(0, 16);",
  "Date.parse(date);\n    if (!Number.isFinite(clé)) continue;\n"));
write("creneaux.test.js", `import assert from "node:assert/strict";
import { test } from "node:test";
import { importer } from "./creneaux.js";

const lignes = [
  { date: "2026-10-25T02:30:00+02:00", salle: "A" },
  { date: "2026-10-25T02:30:00+01:00", salle: "A" },
];

test("Les deux créneaux de 02 h 30 sont conservés", () => {
  assert.equal(importer(lignes).size, 2);
});
`);
git("add", "creneaux.js", "creneaux.test.js");
git("commit", "--no-gpg-sign", "-m", "Conserver les deux créneaux de 02 h 30");
console.log(root);
