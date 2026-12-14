// Cree un depot synthetique de banc : contenu deterministe (graine), historique
// git propre. Appele par fixtures.ps1 ; equivalent Node de docs/demo-planning.mjs
// pour eviter les pieges de quoting PowerShell.
//
// Usage : node make-fixture.mjs --path <dir> --seed <n> [--big-lines <n>]
// Sortie stdout : chemin long du depot.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) =>
  a.startsWith("--") ? [a.slice(2), arr[i + 1]] : null).filter(Boolean));
const root = args.path;
const seed = Number(args.seed || 1);
const bigLines = Number(args["big-lines"] || 0);

mkdirSync(root, { recursive: true });

let state = seed >>> 0;
function rnd() {
  state |= 0; state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
  "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];
const line = (n) => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]).join(" ");

const readme = [`# Depot synthetique de banc (graine ${seed})`, ""];
for (let i = 0; i < 40; i++) readme.push(`Ligne ${i} : ${line(8)}.`);
writeFileSync(join(root, "README.md"), readme.join("\r\n") + "\r\n");

const src = ["export function somme(a, b) {", "  return a + b;", "}", ""];
for (let i = 0; i < 60; i++) {
  src.push(`// commentaire ${i} : ${line(6)}`);
  src.push(`export const valeur${i} = ${Math.floor(rnd() * 1000)};`);
}
mkdirSync(join(root, "src"), { recursive: true });
writeFileSync(join(root, "src", "outils.js"), src.join("\r\n") + "\r\n");
writeFileSync(join(root, "package.json"), `{ "name": "fixture-${seed}", "private": true }\r\n`);

if (bigLines > 0) {
  const parts = [];
  for (let i = 0; i < bigLines; i++) parts.push(`ligne ${i} :: ${line(10)}`);
  writeFileSync(join(root, "gros-fichier.txt"), parts.join("\r\n") + "\r\n");
}

// Historique git propre ; aucun hook du depot parent (core.hooksPath=.git/bench-hooks).
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
function git(...argv) {
  execFileSync("git", [
    "-c", "user.name=Banc SVLight", "-c", "user.email=banc@example.org",
    "-c", "core.hooksPath=.git/bench-hooks", "-c", "core.autocrlf=false", ...argv,
  ], { cwd: root, env, stdio: ["ignore", "ignore", "inherit"] });
}
git("init", "--template=", "-b", "main");
git("add", ".");
git("commit", "--no-gpg-sign", "-m", `Fixture de banc (graine ${seed})`);

console.log(root);
