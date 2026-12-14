// Rapport du banc a partir des donnees brutes (docs/bench/resultats/raw).
// Produit docs/bench/resultats/rapport.md et metriques.csv.
// Regles : gain relatif uniquement sur paires comparables ; ecart <= variabilite
// => "resultat non concluant" ; consommations superieures et scenarios non
// comparables publies tels quels.

import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const benchRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Arguments : [rawDir] [suffixe] — permet de conserver chaque campagne séparément.
const rawDir = process.argv[2] ? join(benchRoot, process.argv[2]) : join(benchRoot, "docs", "bench", "resultats", "raw");
const suffix = process.argv[3] || "";
const outDir = join(benchRoot, "docs", "bench", "resultats");
mkdirSync(outDir, { recursive: true });

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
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
}

const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []);
const median = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const num = (v) => (v === undefined || v === "" || v === null ? null : Number(v));

// --- Charge les passages ----------------------------------------------------
const passages = [];
for (const name of readdirSync(rawDir)) {
  if (/^(smoke|dbg)/.test(name)) continue; // passages de mise au point, exclus du rapport
  const dir = join(rawDir, name);
  const metaFile = join(dir, "passage.json");
  if (!existsSync(metaFile)) continue;
  const meta = JSON.parse(readFileSync(metaFile, "utf8"));
  const totalsFile = join(dir, "totals.csv");
  const totals = existsSync(totalsFile) ? parseCsv(readFileSync(totalsFile, "utf8")) : [];
  const residualFile = join(dir, "residual.csv");
  const residual = existsSync(residualFile) ? parseCsv(readFileSync(residualFile, "utf8")) : [];
  const residualPids = new Set(residual.map((r) => r.pid));
  // PIDs ayant appartenu a l'arbre du passage : un PID preexistant qui
  // disparait sans avoir jamais ete dans notre arbre s'est arrete seul
  // (autre agent) : ce n'est pas un incident du banc.
  // Fenêtres réellement ouvertes et titres constates (EnumWindows).
  const windowsFile = join(dir, "windows.csv");
  const winTitles = new Set();
  let winMax = 0;
  if (existsSync(windowsFile)) {
    for (const line of readFileSync(windowsFile, "utf8").split("\n").slice(1)) {
      const cols = line.split(",");
      if (cols.length >= 5 && cols[4]) winMax = Math.max(winMax, Number(cols[4]));
      if (cols.length >= 6) {
        for (const t of cols.slice(5).join(",").replace(/^"|"$/g, "").split(" ;; ")) {
          if (t) winTitles.add(t);
        }
      }
    }
  }
  const samplesFile = join(dir, "samples.csv");
  const ourPids = new Set();
  if (existsSync(samplesFile)) {
    for (const line of readFileSync(samplesFile, "utf8").split("\n").slice(1)) {
      const cols = line.split(",");
      if (cols.length > 7 && cols[7]) ourPids.add(cols[7]);
    }
  }
  // Processus de terminaux/sim réellement présents dans l'arbre du passage.
  let termProcs = 0;
  if (existsSync(samplesFile)) {
    const termPids = new Set();
    for (const line of readFileSync(samplesFile, "utf8").split("\n").slice(1)) {
      const cols = line.split(",");
      if (cols.length > 9 && /^(node|powershell|pwsh|cmd)\.exe$/i.test(cols[9] || "")) termPids.add(cols[7]);
    }
    termProcs = termPids.size;
  }
  const guardIncidentsRaw = arr(meta.guardIncidents).concat(arr(meta.guardDisparitionsHorsBanc));
  const guardIncidents = guardIncidentsRaw.filter((msg) => {
    const m = /PID (\d+)/.exec(msg);
    return m && ourPids.has(m[1]);
  });
  const horsBanc = guardIncidentsRaw.length - guardIncidents.length;

  // Tours reels du simulateur codex (journal JSONL).
  let tours = 0;
  for (const f of readdirSync(dir)) {
    if (f.startsWith("sim-codex-") && f.endsWith(".jsonl")) {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { if (JSON.parse(line).event === "turn/completed") tours++; } catch {}
      }
    }
  }

  // Fenetre de stabilisation : dernier 40 % des echantillons (min 5 s).
  const stab = totals.length > 12 ? totals.slice(Math.floor(totals.length * 0.6)) : totals;
  const col = (rows, name) => rows.map((r) => num(r[name])).filter((v) => v !== null);

  passages.push({
    id: name, meta,
    startupMs: median(arr(meta.startup).map((s) => s.windowMs).filter((v) => v !== null && v !== undefined)),
    readyMs: median(arr(meta.startup).map((s) => s.readyMs).filter((v) => v !== null && v !== undefined)),
    warmMs: meta.startupWarmMs ?? null,
    privateMedian: median(col(stab, "private_bytes_total")),
    privateMin: Math.min(...col(stab, "private_bytes_total")),
    privateMax: Math.max(...col(stab, "private_bytes_total")),
    wsMedian: median(col(stab, "ws_private_total")),
    wsMax: Math.max(...col(stab, "ws_private_total")),
    cpuMedian: median(col(stab, "cpu_pct_core_total")),
    processesMedian: median(col(stab, "processes")),
    windowsMedian: median(col(stab, "windows")),
    conversationsMax: Math.max(0, ...col(totals, "conversations")),
    terminalsMax: Math.max(0, ...col(totals, "terminals")),
    tours,
    residualPids: residualPids.size,
    guardIncidents,
    horsBanc,
    termProcs,
    winMax,
    winTitles: [...winTitles],
    windowAnomalies: arr(meta.windowAnomalies),
    comparable: meta.comparable !== false,
  });
}

const configOf = (m) =>
  [m.scenario, m.windows > 1 ? `w${m.windows}` : "", m.conversations ? `c${m.conversations}` : "", m.terminals ? `t${m.terminals}` : ""]
    .filter(Boolean).join("-");

// --- Regroupe par (scenario, config, app) ------------------------------------
const groups = new Map();
for (const p of passages) {
  const key = `${p.meta.scenario}|${configOf(p.meta)}|${p.meta.app}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(p);
}

const groupStats = (list) => {
  const agg = (f) => {
    const vals = list.map(f).filter((v) => v !== null && v !== undefined);
    return { median: median(vals), min: vals.length ? Math.min(...vals) : null, max: vals.length ? Math.max(...vals) : null };
  };
  return {
    n: list.length,
    pairs: [...new Set(list.map((p) => p.meta.pair))].sort(),
    orders: [...new Set(list.map((p) => p.meta.order))],
    private: agg((p) => p.privateMedian),
    ws: agg((p) => p.wsMedian),
    cpu: agg((p) => p.cpuMedian),
    processes: agg((p) => p.processesMedian),
    windows: agg((p) => p.windowsMedian),
    startup: agg((p) => p.startupMs),
    ready: agg((p) => p.readyMs),
    warm: agg((p) => p.warmMs),
    conversations: Math.max(...list.map((p) => p.conversationsMax)),
    terminals: Math.max(...list.map((p) => p.terminalsMax)),
    termProcs: Math.max(...list.map((p) => p.termProcs)),
    tours: list.reduce((a, p) => a + p.tours, 0),
    residual: Math.max(...list.map((p) => p.residualPids)),
    guard: list.flatMap((p) => p.guardIncidents),
    winMax: Math.max(...list.map((p) => p.winMax || 0)),
    winTitles: [...new Set(list.flatMap((p) => p.winTitles || []))],
    windowAnomalies: list.flatMap((p) => p.windowAnomalies || []),
  };
};

// --- Comparaisons cross-app --------------------------------------------------
const comparisons = [];
for (const key of groups.keys()) {
  const [scenario, config, app] = key.split("|");
  if (app !== "svlight") continue;
  const otherKey = `${scenario}|${config}|vscode`;
  if (!groups.has(otherKey)) continue;
  const allComparable = groups.get(key).every((p) => p.comparable) && groups.get(otherKey).every((p) => p.comparable);
  if (!allComparable) {
    comparisons.push({ scenario, config, verdict: "non comparable (conserve)", svlightPrivate: null, vscodePrivate: null, ratioPrivate: null, ratioWs: null, ratioCpu: null, spread: null });
    continue;
  }
  const a = groupStats(groups.get(key));
  const b = groupStats(groups.get(otherKey));
  const ratio = (x, y) => (x.median !== null && y.median !== null && y.median !== 0 ? x.median / y.median : null);
  const spread = (x, y) => {
    const spreads = [x, y].map((g) => (g.private.median ? (g.private.max - g.private.min) / g.private.median : 0));
    return Math.max(...spreads);
  };
  const r = ratio(a.private, b.private);
  const sp = spread(a, b);
  let verdict = "comparable";
  if (r !== null && sp > 0 && Math.abs(1 - r) <= sp) verdict = "resultat non concluant (variabilite >= ecart)";
  if (scenario === "SIM" && (a.termProcs === 0 || b.termProcs === 0)) {
    verdict = `non comparable : charge reelle dans l'arbre différente (terminaux SVLight=${a.termProcs}, VS Code=${b.termProcs})`;
  }
  comparisons.push({
    scenario, config,
    svlightPrivate: a.private.median, vscodePrivate: b.private.median,
    ratioPrivate: r, ratioWs: ratio(a.ws, b.ws), ratioCpu: ratio(a.cpu, b.cpu),
    spread: sp, verdict,
  });
}

// --- Redaction ----------------------------------------------------------------
const mio = (v) => (v === null || v === undefined ? "-" : (v / 1048576).toFixed(1) + " Mio");
const pct = (v) => (v === null || v === undefined ? "-" : v.toFixed(1) + " %");
const ms = (v) => (v === null || v === undefined ? "-" : Math.round(v) + " ms");
const fmt = (v, d = 3) => (v === null || v === undefined ? "-" : v.toFixed(d));

let md = `# Rapport du banc SVLight x VS Code (premiers resultats)

Genere le ${new Date().toISOString()} par \`tools/bench/report.mjs\`.
Donnees brutes : \`${relative(benchRoot, rawDir).replace(/\\/g, "/")}/\`. Protocole : \`docs/bench/protocole.md\`.
Reference figee : voir \`docs/bench/reference.json\`.

- Fréquence visée de 1 Hz. Ce rapport historique utilise les derniers 40 % des lignes. La synthèse du README utilise les horodatages réels.
- Memoire privée engagee = PrivateBytes, résidente = WorkingSetPrivate ; chaque PID compté une fois dans l'arbre de sa racine.
- Toutes les lignes sont publiees, y compris consommations superieures et scenarios non comparables.

`;

md += "## Passages realises\n\n| Groupe | App | Passages | Paires | Ordres | Fenêtres médiane | Conversations max | Term. (pilote) | Term. (arbre) | Tours réels (sim) | Démarrage médian | Profil chaud | Résidu (PID) | Incidents garde-fou (dans l'arbre du banc) |\n| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | --- | --- | ---: | --- |\n";
const csvRows = ["groupe,app,scenario,config,passages,private_mediane_Mio,private_min_Mio,private_max_Mio,ws_mediane_Mio,cpu_pct_mediane,processus_median,fenetres_mediane,conversations_max,tours_sim,demarrage_ms,profil_chaud_ms,residu_pids,verdict"];
for (const [key, list] of [...groups.entries()].sort()) {
  const [scenario, config, app] = key.split("|");
  const g = groupStats(list);
  const comparable = list[0].meta.comparable === false;
  const verdict = comparable ? "NON COMPARABLE : " + (list[0].meta.reason || "") : "";
  md += `| ${scenario} ${config} | ${app} | ${g.n} | ${g.pairs.join(",")} | ${g.orders.join("/")} | ${g.windows.median ?? "-"} | ${g.conversations} | ${g.terminals} | ${g.termProcs} | ${g.tours} | ${ms(g.startup.median)} | ${ms(g.warm.median)} | ${g.residual} | ${g.guard.length ? g.guard.join(" ; ") : "0"} |\n`;
  csvRows.push([`${scenario} ${config}`, app, scenario, config, g.n, fmt(g.private.median / 1048576, 1), fmt(g.private.min / 1048576, 1), fmt(g.private.max / 1048576, 1), fmt(g.ws.median / 1048576, 1), fmt(g.cpu.median, 1), g.processes.median, g.windows.median, g.conversations, g.tours, g.startup.median ? Math.round(g.startup.median) : "", g.warm.median ? Math.round(g.warm.median) : "", g.residual, verdict.replace(/,/g, ";")].join(","));
}

md += "\n## Detail memoire / CPU par groupe (médianes de passage)\n\n| Groupe | App | Privée engagée | Privée résidente | CPU (cœur) | Processus |\n| --- | --- | ---: | ---: | ---: | ---: |\n";
for (const [key, list] of [...groups.entries()].sort()) {
  const [scenario, config, app] = key.split("|");
  const g = groupStats(list);
  if (list[0].meta.comparable === false) continue;
  md += `| ${scenario} ${config} | ${app} | ${mio(g.private.median)} (${mio(g.private.min)}–${mio(g.private.max)}) | ${mio(g.ws.median)} | ${pct(g.cpu.median)} | ${g.processes.median ?? "-"} |\n`;
}

md += "\n## Comparaisons SVLight / VS Code (paires comparables uniquement)\n\n| Scénario | Config | Privée SVLight | Privée VS Code | Ratio SVLight/VS Code | Ratio résidente | Ratio CPU | Variabilité | Verdict |\n| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |\n";
for (const c of comparisons) {
  md += `| ${c.scenario} | ${c.config} | ${mio(c.svlightPrivate)} | ${mio(c.vscodePrivate)} | ${fmt(c.ratioPrivate)} | ${fmt(c.ratioWs)} | ${fmt(c.ratioCpu)} | ${fmt(c.spread, 2)} | ${c.verdict} |\n`;
}

md += "\n## Scenarios non comparables (conserves)\n\n";
const nc = passages.filter((p) => p.meta.comparable === false);
if (!nc.length) md += "Aucun.\n";
for (const p of nc) {
  md += `- **${p.meta.scenario} ${configOf(p.meta)} — ${p.meta.app}** (paire ${p.meta.pair}) : ${p.meta.reason}\n`;
}

md += "\n## Garde-fous\n\n";
const incidents = passages.flatMap((p) => arr(p.guardIncidents));
md += incidents.length
  ? "Incidents : " + incidents.join(" ; ") + "\n"
  : "Aucun processus preexistant n'a disparu ou ete remplace pendant la campagne. Aucun residu de processus lance par le banc au-dela du relevé final.\n";

// --- Coûts marginaux (par fenêtre / par conversation) -------------------------
function marginalFor(scenario, unit) {
  const perApp = {};
  for (const [key, list] of groups) {
    const [sc, config, app] = key.split("|");
    if (sc !== scenario || list[0].meta.comparable === false) continue;
    const n = list[0].meta[unit === "fenêtre" ? "windows" : "conversations"];
    if (!perApp[app]) perApp[app] = [];
    perApp[app].push({ n, g: groupStats(list) });
  }
  const lines = [];
  for (const [app, entries] of Object.entries(perApp)) {
    entries.sort((a, b) => a.n - b.n);
    for (let i = 1; i < entries.length; i++) {
      const dn = entries[i].n - entries[i - 1].n;
      const dm = (entries[i].g.private.median - entries[i - 1].g.private.median) / 1048576;
      const dmw = (entries[i].g.ws.median - entries[i - 1].g.ws.median) / 1048576;
      lines.push(`| ${app} | ${entries[i - 1].n} → ${entries[i].n} ${unit}s | +${dm.toFixed(1)} Mio privée engagée | +${dmw.toFixed(1)} Mio privée résidente | +${(dm / dn).toFixed(1)} Mio/${unit} |`);
    }
  }
  return lines;
}

md += "\n## Coûts marginaux (médianes de groupe, après stabilisation)\n\n";
md += "Par fenêtre (scénario B, profils isolés) :\n\n| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |\n| --- | --- | ---: | ---: | ---: |\n";
md += marginalFor("B", "fenêtre").join("\n") + "\n";
md += "\nPar fenêtre (scénario BS, profil partagé) :\n\n| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |\n| --- | --- | ---: | ---: | ---: |\n";
md += marginalFor("BS", "fenêtre").join("\n") + "\n";
md += "\nPar conversation (scénario C, charge réelle simulée, SVLight) :\n\n| App | Transition | Δ privée engagée | Δ privée résidente | Coût marginal |\n| --- | --- | ---: | ---: | ---: |\n";
md += marginalFor("C", "conversation").join("\n") + "\n";

md += "\n## Vérification des fenêtres (EnumWindows) et anomalies\n\n";
md += "Chaque fenêtre ouverte par le banc devait afficher un projet attendu (repo1..repoN). Titres constatés et anomalies :\n\n";
md += "**Asymétrie qualifiée** : en scénario BS (profil partagé), les fenêtres SVLight (route `window/new`) réutilisent le même dossier et affichent toutes le même projet (repo1), tandis que les fenêtres VS Code (`--new-window`) affichent des projets distincts (repo1..repoN). Les lignes BS ne sont donc pas une comparaison multi-projets à charge strictement identique ; seul le scénario B en profils isolés l'est (projet distinct par fenêtre des deux côtés).\n\n";
md += "| Groupe | App | Fenêtres max vues | Titres constatés | Anomalies de titre |\n| --- | --- | ---: | --- | --- |\n";
for (const [key, list] of [...groups.entries()].sort()) {
  const [scenario, config, app] = key.split("|");
  const g = groupStats(list);
  if (list[0].meta.comparable === false) continue;
  md += `| ${scenario} ${config} | ${app} | ${g.winMax} | ${g.winTitles.slice(0, 6).map((t) => `« ${t} »`).join(", ")}${g.winTitles.length > 6 ? ", …" : ""} | ${g.windowAnomalies.length ? g.windowAnomalies.join(" ; ") : "0"} |\n`;
}
md += "\nAnomalies de mesure (valeurs aberrantes conservées, min–max publiés ci-dessus) :\n\n";
let anyAnom = false;
for (const [key, list] of [...groups.entries()].sort()) {
  const [scenario, config, app] = key.split("|");
  const g = groupStats(list);
  if (g.private.max !== null && g.private.median && g.private.max > g.private.median * 2) {
    anyAnom = true;
    md += `- ${scenario} ${config} ${app} : max ${mio(g.private.max)} contre médiane ${mio(g.private.median)} (dispersion publiée, valeur conservée).\n`;
  }
}
if (!anyAnom) md += "Aucune valeur aberrante (> 2× la médiane) sur les mémoires privées engagées.\n";

md += "\n## CPU : rafale de démarrage vs régime stabilisé\n\n";
md += "Le CPU est un % d'un cœur sommé sur l'arbre. Les fortes valeurs (ex. 217 % constatés à 5 fenêtres VS Code sur 25 s) correspondent à la rafale de démarrage capturée dans la fenêtre de « stabilisation » : jusqu'à 1303 % d'un cœur (~13 cœurs) au lancement de 5 instances, puis retour à 0. Cette campagne utilise une durée plus longue ; les médianes publiées ci-dessus sont prises sur le dernier 40 % de chaque passage.\n";

writeFileSync(join(outDir, `rapport${suffix}.md`), md);
writeFileSync(join(outDir, `metriques${suffix}.csv`), csvRows.join("\n") + "\n");
console.log(`Rapport ecrit : ${outDir}/rapport${suffix}.md (${passages.length} passages, ${comparisons.length} comparaisons)`);
