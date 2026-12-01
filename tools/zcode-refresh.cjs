const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const [root, git, launcher, tag, version, patch] = process.argv.slice(1);

function run(program, args, cwd, input) {
  const result = spawnSync(program, args, { cwd, input, stdio: [input ? "pipe" : "ignore", "inherit", "inherit"], windowsHide: true });
  if (result.error || result.status !== 0) throw new Error("Échec de " + path.basename(program) + " " + args[0] + ".");
}

try {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Version ZCode invalide.");
  const source = fs.mkdtempSync(path.join(root, "source-" + tag + "-"));
  run(git, ["-c", "core.longpaths=true", "clone", "--depth", "1", "--branch", tag, "https://github.com/zai-org/ZCode.git", source], root);
  const declared = JSON.parse(fs.readFileSync(path.join(source, "apps/zcode-cli/package.json"), "utf8")).version;
  if (declared !== version) throw new Error("Le code publié ne correspond pas à la version annoncée.");
  const toolchain = fs.readFileSync(path.join(source, "mise.toml"), "utf8");
  const nodeVersion = /^node = "([\d.]+)"$/m.exec(toolchain)?.[1];
  const pnpmVersion = /^pnpm = "([\d.]+)"$/m.exec(toolchain)?.[1];
  if ("v" + nodeVersion !== process.version || !pnpmVersion) throw new Error("Cette version ZCode demande une autre chaîne Node.js.");
  const pnpm = path.join(root, "pnpm-" + pnpmVersion, "node_modules/pnpm/bin/pnpm.cjs");
  if (!fs.existsSync(pnpm)) throw new Error("Cette version ZCode demande une autre version de pnpm.");
  run(git, ["apply", "-"], source, patch);
  process.env.CI = "true";
  process.env.ELECTRON_SKIP_BINARY_DOWNLOAD = "1";
  process.env.PATH = path.dirname(process.execPath) + path.delimiter + process.env.PATH;
  run(process.execPath, [pnpm, "--filter", "@zcode/cli...", "install", "--frozen-lockfile", "--ignore-scripts",
    "--store-dir", path.join(root, "pnpm-store"), "--reporter", "append-only"], source);
  run(process.execPath, [pnpm, "--filter", "@zcode/cli...", "build"], source);
  const cli = path.join(source, "apps/zcode-cli/packages/cli/dist/zcode.cjs");
  const built = spawnSync(process.execPath, [cli, "--version"], { cwd: source, encoding: "utf8", windowsHide: true });
  if (built.status !== 0 || built.stdout.trim() !== version) throw new Error("Le nouveau binaire ZCode ne répond pas correctement.");
  if ([process.execPath, cli].some((name) => /[%\r\n"]/.test(name))) throw new Error("Chemin du lanceur ZCode invalide.");
  const temporary = launcher + ".svlight-" + process.pid;
  fs.writeFileSync(temporary, '@echo off\r\n"' + process.execPath + '" "' + cli + '" %*\r\n', { flag: "wx" });
  try { fs.renameSync(temporary, launcher); }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  console.log("ZCode " + version);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
