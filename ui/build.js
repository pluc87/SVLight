import { build } from "esbuild";
import { copyFile, cp, mkdir, readdir, rm } from "node:fs/promises";

await mkdir("dist", { recursive: true });
for (const entry of await readdir("dist", { withFileTypes: true })) {
  if (entry.isFile() && /^(?:app|semantic-worker|[\w-]+-[A-Z0-9]{8})\.js$/.test(entry.name)) {
    await rm("dist/" + entry.name);
  }
}
await build({ entryPoints: ["ui/app.js"], bundle: true, splitting: true, format: "esm", minify: true, outdir: "dist" });
await build({
  entryPoints: ["ui/semantic-worker.js"], outfile: "dist/semantic-worker.js", bundle: true,
  format: "esm", minify: true, external: ["fs", "path", "os", "crypto", "perf_hooks", "inspector", "module", "source-map-support"],
});
await Promise.all([
  copyFile("ui/index.html", "dist/index.html"),
  copyFile("ui/style.css", "dist/style.css"),
  cp("ui/assets", "dist/assets", { recursive: true }),
  copyFile("node_modules/@xterm/xterm/css/xterm.css", "dist/terminal.css"),
  copyFile("node_modules/typescript/lib/lib.es5.d.ts", "dist/lib.es5.d.ts"),
]);
