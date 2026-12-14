// Generateur de trafic deterministe pour terminaux (charge SIMULEE).
// Lit des lignes sur stdin, repond par morceaux, comme un agent occupe.
// Mêmes variables d'environnement que sim-codex.mjs.

import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const SEED = Number(process.env.SIM_SEED || 1);
const CHUNKS = Number(process.env.SIM_CHUNKS || 6);
const TEXT_LEN = Number(process.env.SIM_TEXT_LEN || 500);
const STEP_MS = Number(process.env.SIM_STEP_MS || 150);
const LOG = process.env.SIM_LOG || "";

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
  "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let counter = 0;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  counter += 1;
  const rand = mulberry32(SEED * 7919 + counter);
  let text = "";
  while (text.length < TEXT_LEN) text += WORDS[Math.floor(rand() * WORDS.length)] + " ";
  text = text.slice(0, TEXT_LEN);
  if (LOG) appendFileSync(LOG, JSON.stringify({ event: "reponse", n: counter, len: text.length, at: Date.now() }) + "\n");
  const chunkSize = Math.max(1, Math.ceil(text.length / CHUNKS));
  let sent = 0;
  const timer = setInterval(() => {
    if (sent >= text.length) { clearInterval(timer); process.stdout.write("\n"); return; }
    process.stdout.write(text.slice(sent, sent + chunkSize));
    sent += chunkSize;
  }, STEP_MS);
});
rl.on("close", () => process.exit(0));
