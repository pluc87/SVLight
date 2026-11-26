import ts from "typescript";

const root = "/workspace";
const lib = "/lib.es5.d.ts";
const standardLibrary = fetch("/lib.es5.d.ts").then((response) => response.text());
const actions = {
  definition: "getDefinitionAtPosition",
  typeDefinition: "getTypeDefinitionAtPosition",
  implementation: "getImplementationAtPosition",
  references: "getReferencesAtPosition",
};

function parent(path) {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

function compilerOptions(files, source) {
  for (let directory = parent(source); directory.startsWith(root); directory = parent(directory)) {
    const path = ["tsconfig.json", "jsconfig.json"].map((name) => directory + "/" + name).find((name) => files.has(name));
    if (path) {
      const parsed = ts.parseConfigFileTextToJson(path, files.get(path));
      if (parsed.config && !parsed.error) {
        return ts.convertCompilerOptionsFromJson(parsed.config.compilerOptions || {}, directory).options;
      }
      break;
    }
  }
  return {};
}

async function navigate({ name, offset, action, files: entries }) {
  const files = new Map(entries.map(({ name, text }) => [root + "/" + name, text]));
  const source = root + "/" + name;
  const f = files.get(source);
  if (!f || offset < 0 || offset > f.length || !Object.hasOwn(actions, action)) return [];
  const roots = Array.from(files.keys()).filter((name) => /\.[cm]?[jt]sx?$/i.test(name));
  files.set(lib, await standardLibrary);
  const directories = new Set(["/"]);
  for (const path of files.keys()) {
    for (let directory = parent(path); !directories.has(directory); directory = parent(directory)) {
      directories.add(directory);
    }
  }
  const settings = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
    ...compilerOptions(files, source), allowJs: true, noEmit: true, types: [],
  };
  const host = {
    getCompilationSettings: () => settings,
    getScriptFileNames: () => roots,
    getScriptSnapshot: (name) => files.has(name) ? ts.ScriptSnapshot.fromString(files.get(name)) : undefined,
    getScriptVersion: () => "0",
    getCurrentDirectory: () => root,
    getDefaultLibFileName: () => lib,
    directoryExists: (name) => directories.has(name),
    fileExists: (name) => files.has(name),
    readFile: (name) => files.get(name),
    useCaseSensitiveFileNames: () => true,
  };
  const service = ts.createLanguageService(host);
  try {
    const results = service[actions[action]](source, offset) || [];
    const program = service.getProgram();
    const seen = new Set();
    const locations = [];
    for (const { fileName, textSpan } of results) {
      if (!fileName.startsWith(root + "/") || !files.has(fileName)) continue;
      const key = fileName + ":" + textSpan.start;
      if (seen.has(key)) continue;
      seen.add(key);
      const target = program.getSourceFile(fileName);
      const { line, character } = target.getLineAndCharacterOfPosition(textSpan.start);
      const lineStart = target.getPositionOfLineAndCharacter(line, 0);
      const text = files.get(fileName);
      const end = text.indexOf("\n", lineStart);
      locations.push({
        name: fileName.slice(root.length + 1), line: line + 1, column: character + 1,
        preview: text.slice(lineStart, end === -1 ? text.length : end).trim().slice(0, 200),
      });
      if (locations.length >= 200) break;
    }
    return locations;
  } finally {
    service.dispose();
  }
}

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ id: data.id, locations: await navigate(data) });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message });
  }
};
