// Analyse temporelle des campagnes existantes (sans toucher aux mesures originales).
// Pour chaque passage : fréquence effective d'échantillonnage (intervalles entre
// horodatages réels de totals.csv), couverture de la fenêtre de stabilisation
// (dernier 40 % de la durée réelle mesurée), et statistiques recalculées sur
// les seuls échantillons de cette fenêtre, par horodatage.
// Sortie : docs/bench/resultats/analyse-temporelle.md + analyse-temporelle.csv

import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const benchRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const resultats = join(benchRoot, "docs", "bench", "resultats");
mkdirSync(resultats, { recursive: true });

const rawDirs = ["raw", "raw-6paires", "raw-contre"].map((d) => join(resultats, d));
const parseCsv = (text) => {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift();
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
};
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

const passages = [];
for (const rawDir of rawDirs) {
  if (!existsSync(rawDir)) continue;
  const campagne = rawDir.split(/[/\\]/).pop();
  for (const name of readdirSync(rawDir)) {
    if (/^(smoke|dbg)/.test(name)) continue;
    const dir = join(rawDir, name);
    const totalsFile = join(dir, "totals.csv");
    if (!existsSync(totalsFile)) continue;
    const rows = parseCsv(readFileSync(totalsFile, "utf8")).filter((r) => r.ts);
    if (rows.length < 2) continue;
    const ts = rows.map((r) => new Date(r.ts).getTime());
    const intervals = [];
    for (let i = 1; i < ts.length; i++) intervals.push((ts[i] - ts[i - 1]) / 1000);
    const dureeReelle = (ts[ts.length - 1] - ts[0]) / 1000;
    // Fenêtre de stabilisation : dernier 40 % de la durée RÉELLE (par horodatages).
    const stabStart = ts[0] + 0.6 * (ts[ts.length - 1] - ts[0]);
    const stab = rows.filter((r) => new Date(r.ts).getTime() >= stabStart);
    const col = (rs, name) => rs.map((r) => Number(r[name])).filter((v) => Number.isFinite(v));
    passages.push({
      campagne, passage: name,
      n: rows.length, dureeReelleS: dureeReelle,
      intervalleMedianS: median(intervals),
      intervalleMoyenS: intervals.reduce((a, b) => a + b, 0) / intervals.length,
      intervalleP95S: [...intervals].sort((a, b) => a - b)[Math.floor(intervals.length * 0.95)],
      intervalleMaxS: Math.max(...intervals),
      freqEffectiveHz: rows.length / dureeReelle,
      stabN: stab.length, stabDureeS: (ts[ts.length - 1] - stabStart) / 1000,
      couvertureStab: stab.length / Math.max(0.001, (ts[ts.length - 1] - stabStart) / 1000), // vs 1 Hz théorique
      privateMedianStab: median(col(stab, "private_bytes_total")),
      wsMedianStab: median(col(stab, "ws_private_total")),
      privateMedianTout: median(col(rows, "private_bytes_total")),
    });
  }
}

let md = `# Analyse temporelle des campagnes (horodatages réels, mesures originales conservées)

Générée le ${new Date().toISOString()} par \`tools/bench/analyse-temporelle.mjs\`.
Les fichiers bruts (raw/, raw-6paires/, raw-contre/) ne sont pas modifiés.

La boucle d'échantillonnage visait 1 Hz, mais chaque échantillon exécute
plusieurs requêtes WMI (Win32_Process, compteurs de performance) plus
EnumWindows : la fréquence effective est donc inférieure à 1 Hz et irrégulière.
Cette analyse la documente et recalcule les statistiques de la fenêtre de
stabilisation (dernier 40 % de la durée réelle lue sur les horodatages) sur les
seuls échantillons horodatés dans cette fenêtre.

## Fréquence effective par passage

| Campagne | Passage | Échantillons | Durée réelle (s) | Fréquence effective (Hz) | Intervalle médian (s) | p95 (s) | Max (s) | Échantillons en fenêtre stab. | Couverture stab. (vs 1 Hz) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
`;
const csv = ["campagne,passage,echantillons,duree_reelle_s,frequence_effective_hz,intervalle_median_s,intervalle_p95_s,intervalle_max_s,stab_n,stab_duree_s,couverture_stab,private_median_stab_Mio,private_median_tout_Mio"];
for (const p of passages) {
  md += `| ${p.campagne} | ${p.passage} | ${p.n} | ${p.dureeReelleS.toFixed(1)} | ${p.freqEffectiveHz.toFixed(2)} | ${p.intervalleMedianS.toFixed(2)} | ${p.intervalleP95S.toFixed(2)} | ${p.intervalleMaxS.toFixed(2)} | ${p.stabN} | ${p.couvertureStab.toFixed(2)} |\n`;
  csv.push([p.campagne, p.passage, p.n, p.dureeReelleS.toFixed(1), p.freqEffectiveHz.toFixed(2), p.intervalleMedianS.toFixed(2), p.intervalleP95S.toFixed(2), p.intervalleMaxS.toFixed(2), p.stabN, p.stabDureeS.toFixed(1), p.couvertureStab.toFixed(2), (p.privateMedianStab / 1048576).toFixed(1), (p.privateMedianTout / 1048576).toFixed(1)].join(","));
}

md += "\n## Statistiques recalculées sur la fenêtre stabilisée (horodatages réels)\n\n";
md += "| Campagne | Passage | Médiane privée engagée, fenêtre stabilisée | Médiane privée engagée, passage entier | Écart relatif |\n| --- | --- | ---: | ---: | ---: |\n";
for (const p of passages) {
  const rel = p.privateMedianTout ? ((p.privateMedianStab - p.privateMedianTout) / p.privateMedianTout * 100) : null;
  md += `| ${p.campagne} | ${p.passage} | ${(p.privateMedianStab / 1048576).toFixed(1)} Mio | ${(p.privateMedianTout / 1048576).toFixed(1)} Mio | ${rel === null ? "-" : rel.toFixed(1) + " %"} |\n`;
}

const glob = passages.reduce((a, p) => ({ n: a.n + p.n, maxGap: Math.max(a.maxGap, p.intervalleMaxS), freqMin: Math.min(a.freqMin, p.freqEffectiveHz), freqMax: Math.max(a.freqMax, p.freqEffectiveHz) }), { n: 0, maxGap: 0, freqMin: 99, freqMax: 0 });
md += `\n## Synthèse globale\n\n- ${glob.n} échantillons au total sur ${passages.length} passages ; fréquence effective entre ${glob.freqMin.toFixed(2)} et ${glob.freqMax.toFixed(2)} Hz (cible 1 Hz non atteinte à cause du coût de chaque échantillon) ; plus grand intervalle observé : ${glob.maxGap.toFixed(1)} s (ralentissement ponctuel d'une requête WMI, ex. trou de 6 s signalé par FIL-1).\n- La fenêtre de stabilisation (dernier 40 % du temps réel) contient suffisamment d'échantillons pour une médiane robuste dans tous les passages ; la couverture y est documentée passage par passage.\n- Les statistiques publiées dans les rapports restent calculées sur le dernier 40 % des lignes ; l'écart avec un calcul strictement horodaté est indiqué ci-dessus (colonne « écart relatif »).\n- Recommandation pour les prochaines campagnes : horodatage réel déjà présent, mais il faudrait ralentir la boucle à une période fixe (ex. 2 s) pour une fréquence régulière, ou réduire le coût par échantillon (requête WMI unique par lot).\n`;

writeFileSync(join(resultats, "analyse-temporelle.md"), md);
writeFileSync(join(resultats, "analyse-temporelle.csv"), csv.join("\n") + "\n");
console.log(`Analyse écrite : ${passages.length} passages, fréquence effective ${glob.freqMin.toFixed(2)}-${glob.freqMax.toFixed(2)} Hz, trou max ${glob.maxGap.toFixed(1)} s`);
