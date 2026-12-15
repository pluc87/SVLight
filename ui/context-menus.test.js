// Run with node ui/context-menus.test.js. Set VSLIGHT_MENU_BROWSER for another Chromium binary.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ui = dirname(fileURLToPath(import.meta.url));
const browser = process.env.VSLIGHT_MENU_BROWSER || [
  process.env["ProgramFiles(x86)"], process.env.ProgramFiles,
].filter(Boolean).map((root) => join(root, "Microsoft", "Edge", "Application", "msedge.exe")).find(existsSync);
assert(browser, "Set VSLIGHT_MENU_BROWSER to a Chromium browser executable.");

const { outputFiles } = await build({
  stdin: {
    resolveDir: ui,
    contents: `
      import { workspaceFiles } from "./workspace-files.js";
      import { agentClipboard } from "./agent-clipboard.js";
      import { conversationTabs } from "./conversation-tabs.js";
      import { linkedThreads } from "./linked-threads.js";
      import { terminalPanel } from "./terminal-panel.js";
      import { EditorView } from "@codemirror/view";
      import { bindWebLinks } from "./web-links.js";
      import { initI18n } from "./i18n.js";
      import { agentPromptLanguage, initAgentLanguagePreference } from "./agent-prompt-language.js";
      import { editorActions } from "./editor-actions.js";
      import { initStartupPreferences, shouldRestore, preference } from "./startup-preferences.js";
      import { updatePreferences } from "./update-preferences.js";
      import { formatAgentReply } from "./agent-links.js";
      import { formatRelayReply, relayMessage } from "./agent-relay.js";
      import { report, status } from "./dom.js";
      (${run.toString()})().then(
        (checks) => "PASS " + checks.join(", "),
        (error) => "FAIL " + error.stack
      ).then((result) => fetch("/result", { method: "POST", body: result }));
    `,
  },
  bundle: true,
  format: "esm",
  outfile: "app.js",
  write: false,
});
const source = await readFile(join(ui, "index.html"), "utf8");
const html = source.replace(/<script\b[^>]*><\/script>/g, "").replace("</body>", `
  <script type="module" src="/fixture.js"></script>
  </body>`);
const assets = new Map([
  ["/", ["text/html", html]],
  ["/fixture.js", ["text/javascript", outputFiles.find(({ path }) => path.endsWith("app.js")).contents]],
  ["/app.css", ["text/css", outputFiles.find(({ path }) => path.endsWith("app.css")).contents]],
  ["/terminal.css", ["text/css", await readFile(join(ui, "../node_modules/@xterm/xterm/css/xterm.css"))]],
  ["/style.css", ["text/css", await readFile(join(ui, "style.css"))]],
]);
const result = Promise.withResolvers();
const server = createServer(async (request, response) => {
  if (request.method === "POST" && request.url === "/result") {
    try {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 16_384) throw Error("Browser test report is too large.");
      }
      response.writeHead(204).end();
      result.resolve(body);
    } catch (error) {
      response.writeHead(400).end();
      result.reject(error);
    }
    return;
  }
  const asset = assets.get(request.url);
  if (!asset) return response.writeHead(404).end();
  response.writeHead(200, { "Content-Type": asset[0] }).end(asset[1]);
});
const profile = await mkdtemp(join(tmpdir(), "vslight-menu-test-"));
let processExit;
let session;
let timer;
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  session = execFile(browser, [
    "--headless=new", "--disable-gpu", "--disable-software-rasterizer", "--no-first-run", "--disable-background-networking",
    "--no-proxy-server", "--no-default-browser-check", "--disable-features=msEdgeAccountConsistency",
    "--user-data-dir=" + profile,
    "http://127.0.0.1:" + server.address().port,
  ], { windowsHide: true }, (error, _stdout, stderr) => {
    result.reject(Error("Browser exited before reporting a test result. " + (error?.message || stderr.slice(-400))));
  });
  processExit = new Promise((resolve) => session.once("close", resolve));
  timer = setTimeout(() => result.reject(Error("Timed out waiting for the browser test report.")), 45_000);
  const report = await result.promise;
  assert(report.startsWith("PASS "), report);
  console.log(report);
} finally {
  clearTimeout(timer);
  session?.kill();
  await processExit;
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function run() {
  const $ = (id) => document.getElementById(id);
  const get = (selector) => document.querySelector(selector);
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const key = (name, target = document.activeElement, shiftKey = false) => target.dispatchEvent(
    new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }));
  const menu = () => get(".vslight-action-menu[popover=auto]:popover-open");
  const options = (panel = menu()) => [...panel.querySelectorAll("button")];
  const label = (option) => option.firstElementChild.textContent;
  const pick = (name, panel) => {
    const option = options(panel).find((candidate) => label(candidate) === name);
    check(option && !option.disabled, "Expected enabled action " + name);
    option.click();
  };
  function rightClick(node, x = 20, y = 20) {
    const nativeAllowed = node.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y,
    }));
    check(!nativeAllowed, "Native menu still allowed on " + node.id + " " + node.className);
  }
  const textSelection = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  };

  const checks = [];
  let clipboard = "";
  let pendingRead;
  let trusted = true;
  let scope = "thread-a";
  const calls = [];
  Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async (text) => { clipboard = text; },
    readText: () => pendingRead || Promise.resolve(clipboard),
  } });
  const project = { root: "C:/Fixture", platform: "windows", get trusted() { return trusted; } };
  const noop = () => {};
  const diff = "diff --git a/main.js b/main.js\n@@ -1 +1 @@\n-const old = 1;\n+const value = 2;";
  const api = async (route, body) => {
    calls.push([route, body]);
    if (route.startsWith("files?")) return [{ name: "nested", directory: true }, { name: "main.js" }, { name: "README.md" }];
    if (route.startsWith("file?")) return {
      text: route.endsWith("README.md") ? "# Heading\n\n[Web](https://example.test/) and **bold**." : "const value = 2;\n",
      version: "v1", encoding: "UTF-8",
    };
    if (route.startsWith("diff?")) return diff;
    return [];
  };
  function trust(value) {
    trusted = value;
    $("workspace-trust").hidden = false;
    $("workspace-restricted").hidden = value;
  }
  trust(true);
  initI18n();
  initAgentLanguagePreference();
  initStartupPreferences();
  bindWebLinks(api, () => trusted);
  const stylesheet = get('link[href="/app.css"]');
  if (!stylesheet.sheet) await new Promise((resolve, reject) => {
    stylesheet.addEventListener("load", resolve, { once: true });
    stylesheet.addEventListener("error", () => reject(Error("Menu stylesheet failed to load")), { once: true });
  });
  const files = workspaceFiles({
    api, workspace: () => project, quickAction: noop, reviewSettings: noop, reviewScope: () => "fixture",
    searchProject: noop, semanticNavigation: noop, refreshGit: async () => {},
    sendReview: noop, layoutChanged: noop,
    lsp: { attach: noop, close: noop, changed: noop, running: () => false, query: noop },
    showHistory: noop, terminalHere: noop,
  });
  await files.refreshFiles();
  $("files").hidden = false;
  await files.setExplorerRoot("repo");
  await get(".tree-row[data-path='repo/nested']").onclick({ altKey: false });
  rightClick($("files"), innerWidth - 1, innerHeight - 1);
  check(menu().textContent.includes("Créer dans repo"), "Explorer background lost its root");
  const bounds = menu().getBoundingClientRect();
  check(bounds.right <= innerWidth && bounds.bottom <= innerHeight, "Root menu exceeds the viewport");
  key("ArrowDown");
  key("Enter");
  check($("entry-name").value === "repo/", "Creation inherited the selected subfolder");
  $("entry-dialog").close();
  await tick();
  const row = get(".tree-row[data-path='repo/main.js']");
  row.focus();
  key("F10", row, true);
  check(label(options()[0]) === "Ouvrir le fichier" && options().some(o => label(o) === "Ouvrir à droite"), "Wrong file-row menu with Shift+F10");
  key("End");
  key("ArrowRight");
  const submenu = get(".vslight-action-menu[popover=manual]:popover-open");
  check(submenu?.contains(document.activeElement), "ArrowRight did not focus the submenu");
  key("ArrowLeft");
  check(!submenu.isConnected && label(document.activeElement) === "Autres actions", "ArrowLeft did not restore parent focus");
  key("Escape");
  check(document.activeElement === row, "Escape did not restore row focus");
  trust(false);
  rightClick(row);
  check(!options().some(o => label(o) === "Ouvrir hors de SVLight"), "External open in restricted mode");
  key("Escape");
  trust(true);
  rightClick(row);
  pick("Ouvrir hors de SVLight");
  await tick();
  check(calls.some(([route, body]) => route === "shell/open-reference" && body.name === "repo/main.js"), "Wrong external target");
  for (const [action, route] of [["Copier", "files/create"], ["Couper", "files/rename"]]) {
    rightClick(get(".tree-row[data-path='repo/main.js']"));
    pick(action);
    rightClick(get(".tree-row[data-path='repo/nested']"));
    pick("Coller · main.js");
    await tick();
    check(calls.some(([r, body]) => r === route && body.name === "repo/nested/main.js" &&
      (body.copyFrom || body.from) === "repo/main.js"), "Wrong explorer transfer " + action);
  }
  rightClick($("files"));
  check(!options().some(o => label(o).startsWith("Coller")), "Cut still pending");
  pick("Tout replier");
  await tick();
  check(get(".tree-row[data-path='repo/nested']").getAttribute("aria-expanded") === "false", "Folder still open");
  checks.push("explorer and submenus");

  $("file-tabs").focus();
  key("ContextMenu", $("file-tabs"));
  check(options().some((option) => label(option) === "Nouveau notebook"), "Missing background tab actions");
  key("Escape");
  await files.openFile("repo/main.js");
  const editorTab = get("#file-tabs .tab-label");
  rightClick(editorTab);
  check(label(options()[0]) === "Fermer l’onglet", "Missing file tab close action");
  key("Escape");
  const content = get(".cm-content");
  content.focus();
  key("ContextMenu", content);
  check(menu()?.ariaLabel === "Actions de l’éditeur", "CodeMirror did not handle the menu key");
  check(options().some((option) => label(option) === "Actions IA"), "Missing editor AI submenu");
  key("Escape");
  check(document.activeElement === content, "CodeMirror did not regain focus");
  const view = EditorView.findFromDOM(content);
  view.dispatch({ selection: { anchor: 0, head: 8 } });
  const coords = view.coordsAtPos(3);
  rightClick(content, coords.left, (coords.top + coords.bottom) / 2);
  check(view.state.selection.main.from === 0 && view.state.selection.main.to === 8,
    "A right-click inside a CodeMirror selection moved the caret");
  key("Escape");
  const conversation = document.createElement("section");
  conversation.className = "agent-body";
  conversation.style.width = "720px";
  const bar = document.createElement("div");
  bar.className = "session-bar";
  const strip = document.createElement("div");
  strip.className = "session-tabs";
  const service = Object.assign(document.createElement("button"), { id: "toggle-codex", title: "Arrêter Codex" });
  const interrupt = Object.assign(document.createElement("button"), { id: "interrupt", title: "Interrompre le tour" });
  const approvals = Object.assign(document.createElement("section"), { id: "codex-approvals", hidden: true });
  const progress = Object.assign(document.createElement("span"), { className: "composer-progress", hidden: true });
  const conversationPrompt = document.createElement("textarea");
  conversationPrompt.id = "prompt";
  bar.append(service, strip);
  conversation.append(bar, approvals, interrupt, progress, conversationPrompt);
  document.body.append(conversation);
  let slot = 0;
  let activityUpdates = 0;
  const tabCalls = [];
  const conversations = conversationTabs({
    api: async (route, body) => {
      tabCalls.push([route, body]);
      if (route === "agent/tab/open") return ++slot;
    }, reveal: noop, changed: noop, mounted: noop, activityChanged: () => activityUpdates++,
    scope: () => '["fixture","default"]', linkedNumbers: () => new Map() });
  conversations.register("codex", conversation, ({ api: scoped, lookup }) => {
    let current = "principal";
    lookup("toggle-codex").onclick = () => scoped("codex/stop", {});
    lookup("interrupt").onclick = () => scoped("codex/interrupt", {});
    return {
      enabled: true, get current() { return current; }, get title() { return current; },
      async startTab(thread) { current = thread; },
      restoreScroll: noop, setCodex: noop,
    };
  });
  conversations.render("codex");
  const conversationTab = conversation.querySelector(".conversation-tabs button");
  conversationTab.focus();
  key("ContextMenu", conversationTab);
  check(options().some((option) => label(option) === "Renommer le fil"), "Conversation tab lost its keyboard menu");
  key("Escape");
  check(document.activeElement === conversationTab, "Conversation tab did not regain focus");
  const mainClose = conversation.querySelector(".conversation-tabs .session-close");
  check(mainClose.disabled, "Closing the main tab must not stop its service");
  let mainRejected = false;
  try { await conversations.close("codex", conversations.selected("codex")); }
  catch { mainRejected = true; }
  check(mainRejected && !tabCalls.length, "Closing the main conversation called the service");

  for (let index = 1; index < 10; index++) await conversations.open("codex", "Fil " + index, { background: true });
  check(conversations.activity().active === 0, "Idle conversations counted as active");
  const closeConversation = conversation.querySelectorAll(".conversation-tabs .session-close")[1];
  closeConversation.focus();
  key("F10", closeConversation, true);
  key("Escape");
  check(document.activeElement === closeConversation, "Conversation close button did not regain focus");
  for (const { body } of conversations.entries("codex")) body.style.width = "320px";
  const waiting = conversations.entries("codex")[4];
  const working = conversations.entries("codex")[5].body.querySelector(".composer-progress");
  const activityUpdatesBefore = activityUpdates;
  working.hidden = false;
  waiting.body.querySelector(".composer-progress").hidden = false;
  const approval = waiting.body.querySelector("[id=codex-approvals]");
  const card = document.createElement("article");
  card.className = "pending-approval";
  approval.append(card);
  approval.hidden = false;
  await tick();
  check(conversations.activity().active === 2 && conversations.activity().waiting === 1 &&
    activityUpdates > activityUpdatesBefore, "Detached conversations did not report activity and waiting once each");
  const pane = () => conversations.selected("codex").body;
  const picker = () => pane().querySelector('.agent-pane-control[aria-haspopup="menu"]');
  picker().focus();
  key("ArrowDown");
  check(options().length === 10 && label(options()[0]).includes("Autorisation requise"), "Narrow conversation chooser omitted tabs or waiting state");
  key("Home");
  key("Enter");
  check(conversations.selected("codex") === waiting && document.activeElement === picker(), "Keyboard thread switch lost selection or focus");
  check(pane().querySelector('.agent-pane-control[aria-label*="Attends"]').disabled, "Pending approval could be closed");
  approval.hidden = true;
  await tick();
  const more = pane().querySelectorAll('.agent-pane-control[aria-haspopup="menu"]')[1];
  more.focus();
  key("ArrowDown");
  check(options().some((option) => label(option) === "Renommer le fil"), "Narrow tabs lost the rename action");
  pick("Interrompre le tour en cours");
  check(tabCalls.at(-1)[1].route === "codex/interrupt" && tabCalls.at(-1)[1].id === waiting.id, "Interrupt did not target the selected turn");
  await conversations.close("codex", waiting);
  check(tabCalls.at(-1)[0] === "agent/tab/close" && tabCalls.at(-1)[1].id === waiting.id &&
    conversations.entries("codex").length === 9 && !tabCalls.some(([route, body]) => route.endsWith("/stop") || body?.route?.endsWith("/stop")),
  "Closing a thread stopped an agent or removed another conversation");
  check(conversations.activity().active === 1 && conversations.activity().waiting === 0, "Closing a conversation left an active count behind");
  working.hidden = true;
  await tick();
  check(conversations.activity().active === 0, "The last completed turn left an active count behind");
  checks.push("file and conversation tabs, ten narrow tabs, isolated close and interrupt, CodeMirror");

  await files.openFile("repo/README.md");
  files.openMarkdownPreview();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Markdown preview failed to load")), 1500);
    const find = setInterval(() => {
      if (!get("#markdown-preview h1")) return;
      clearInterval(find);
      clearTimeout(timer);
      resolve();
    }, 10);
  });
  const heading = get("#markdown-preview h1");
  textSelection(heading);
  rightClick(heading);
  pick("Copier la sélection");
  check(clipboard.includes("Heading"), "Markdown selection was lost");
  const webLink = get("#markdown-preview .web-link");
  rightClick(webLink);
  check(menu().ariaLabel === "Lien Web", "Markdown link did not take priority");
  pick("Copier l’adresse du lien");
  check(clipboard === "https://example.test/", "Wrong copied link");
  trust(false);
  rightClick(webLink);
  check(!options().some((option) => label(option) === "Ouvrir dans le navigateur"), "Web launch in restricted mode");
  key("Escape");
  trust(true);
  checks.push("Markdown and links");

  await files.openDiff("repo/main.js", "worktree", false);
  const line = get(".diff-line.added");
  rightClick(line);
  pick("Copier la référence");
  check(clipboard === "repo/main.js:1", "Wrong diff reference");
  rightClick(line);
  pick("Commenter le diff");
  check(document.activeElement.matches(".diff-comment textarea"), "Diff comment did not focus its field");
  trust(false);
  rightClick(line);
  check(!options().some((option) => label(option).includes("IA")), "Diff AI action in restricted mode");
  key("Escape");
  rightClick($("save"));
  check(!menu(), "A surface without an action opened a menu");
  $("git-review-summary").hidden = false;
  const summary = document.createElement("h2");
  summary.textContent = "Git review";
  $("git-review-summary").append(summary);
  rightClick(summary);
  pick("Copier");
  check(clipboard === "Git review", "Git summary could not be copied");
  $("line-wrap").hidden = false;
  rightClick($("line-wrap"));
  check(options()[0].querySelector("kbd").textContent === "Alt+Z", "Missing configured shortcut");
  const wrapped = $("line-wrap").ariaPressed;
  pick("Retour à la ligne");
  check($("line-wrap").ariaPressed !== wrapped, "Status menu did not toggle wrapping");
  checks.push("diff, Git summary, and status");

  const form = document.createElement("form");
  const log = document.createElement("div");
  form.append(Object.assign(document.createElement("textarea"), { value: "Hello world" }));
  document.body.append(form, log);
  const prompt = form.firstElementChild;
  let inputs = 0;
  prompt.addEventListener("input", () => inputs++);
  agentClipboard({ api, log, prompt, scope: () => scope, pasteCommand: noop });
  prompt.focus();
  prompt.setSelectionRange(6, 11);
  rightClick(prompt);
  clipboard = "SVLight";
  pick("Coller");
  await tick();
  check(prompt.value === "Hello SVLight" && inputs === 1, "Paste did not preserve the field selection");
  key("ContextMenu", prompt);
  pick("Annuler");
  check(prompt.value === "Hello world", "Context paste lost native text undo");
  let release;
  pendingRead = new Promise((resolve) => { release = resolve; });
  rightClick(prompt);
  pick("Coller");
  scope = "thread-b";
  release("leak");
  await tick();
  check(prompt.value === "Hello world", "An asynchronous paste reached a different thread");
  prompt.readOnly = true;
  rightClick(prompt);
  check(options().find((option) => label(option) === "Coller").disabled, "Paste enabled on a read-only field");
  const message = document.createElement("article");
  message.className = "message";
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = "Write-Output test";
  pre.append(code);
  message.append(pre);
  log.append(message);
  window.getSelection().removeAllRanges();
  rightClick(code);
  check(label(options()[0]) === "Copier le bloc", "Copy block did not come first");
  check(!options().some((option) => label(option) === "Coller dans le terminal"), "Terminal action in restricted mode");
  textSelection(code);
  rightClick(code);
  check(label(options()[0]) === "Copier la sélection", "Selection did not take priority");
  check(document.querySelectorAll(".vslight-action-menu:popover-open").length === 1, "Multiple root menus");
  checks.push("prompt selection, native undo, scope, and agent responses");

  document.documentElement.dataset.theme = "light";
  const luminance = (color) => {
    const [red, green, blue] = color.match(/\d+(?:\.\d+)?/g).slice(0, 3).map((part) => {
      const channel = Number(part) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const checkContrast = (foreground, background, label) => {
    const levels = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    check((levels[0] + 0.05) / (levels[1] + 0.05) >= 4.5, "Light theme contrast for " + label);
  };
  for (const control of document.querySelectorAll("select, select option, select optgroup, #git-stash-message, .settings-card")) {
    const style = getComputedStyle(control);
    checkContrast(style.color, style.backgroundColor, control.id || control.parentElement.id || control.tagName);
  }
  checks.push("light theme dropdown, options and field contrast");
  const language = get("#profiles-menu select[aria-label*='Langue']") || get("#ui-language");
  const agentLanguage = $("agent-prompt-language");
  check(agentLanguage.value === "follow" && agentPromptLanguage().reply.startsWith("Réponds en français"),
    "Agent language follows the interface by default");
  agentLanguage.value = "en";
  agentLanguage.dispatchEvent(new Event("change"));
  check(document.documentElement.lang === "fr" && agentPromptLanguage().reply.startsWith("Reply in English"),
    "English agent language with a French interface");
  const editorRequest = Promise.withResolvers();
  const editor = editorActions({
    api: async (route, body) => {
      if (route === "editor/act") {
        editorRequest.resolve(body);
        return { text: "Mock editor answer" };
      }
      return [];
    },
    addToChat: noop,
    apply: noop,
    status: noop,
  });
  editor.explainDiff("demo.txt", { text: "+message en français", truncated: false });
  const editorPrompt = (await editorRequest.promise).prompt;
  check(editorPrompt.includes("Reply in English") && editorPrompt.includes("Explain the purpose") &&
    editorPrompt.includes("+message en français"), "Generated editor prompt uses the agent language and preserves the diff");
  await tick();
  editor.close();
  for (const [locale, stash, start] of [
    ["de", "Stash-Nachricht", "Codex starten"],
    ["es", "Mensaje del stash", "Iniciar Codex"],
  ]) {
    const changed = new Promise((resolve) => document.addEventListener("vslight:languagechange", resolve, { once: true }));
    language.value = locale;
    language.dispatchEvent(new Event("change"));
    await changed;
    check(document.documentElement.lang === locale && $("git-stash-message").placeholder === stash,
      "Git localization in " + locale);
    check($("toggle-codex").ariaLabel === start, "Agent localization in " + locale);
    check(agentLanguage.value === "en" && agentPromptLanguage().reply.startsWith("Reply in English"),
      "Agent language stays English when the interface changes");
  }
  checks.push("German and Spanish language switching");
  language.value = "en";
  language.dispatchEvent(new Event("change"));
  agentLanguage.value = "follow";
  agentLanguage.dispatchEvent(new Event("change"));
  check($("restore-agents").options[2].textContent === "Ask me", "Startup translation");
  const updateCalls = [];
  const settings = updatePreferences(async (route, body) => { updateCalls.push([route, body]); return null; }, noop);
  const updateMode = $("update-mode");
  updateMode.value = "manual";
  updateMode.dispatchEvent(new Event("change"));
  settings({ trusted: true, updateChannel: true });
  check(!updateCalls.length && $("ask-update").hidden && !$("check-update").disabled, "Manual updates started a request");
  updateMode.value = "ask";
  updateMode.dispatchEvent(new Event("change"));
  check(!updateCalls.length && !$("ask-update").hidden, "Ask before checking");
  $("ask-check").click();
  await tick();
  check(updateCalls.length === 1 && updateCalls[0][1].manual && $("update-result").textContent === "SVLight is up to date.", "Manual check result");
  settings({ trusted: false, updateChannel: true });
  check($("check-update").disabled && $("release-notes").disabled, "Restricted workspace can check updates");
  updateMode.value = "auto";
  updateMode.dispatchEvent(new Event("change"));
  const autoSettings = updatePreferences(async (route, body) => { updateCalls.push([route, body]); return null; }, noop);
  autoSettings({ trusted: true, updateChannel: true });
  autoSettings({ trusted: true, updateChannel: true });
  await tick();
  check(updateCalls.length === 2 && !updateCalls[1][1].manual, "Automatic check must run once");
  checks.push("three update modes");
  $("restore-agents").value = "no";
  $("restore-agents").dispatchEvent(new Event("change"));
  check(!await shouldRestore("agents", ["Codex"]) && preference("projects") === "yes", "Independent preferences");
  $("restore-projects").value = "ask";
  $("restore-projects").dispatchEvent(new Event("change"));
  const ask = shouldRestore("projects", ["repo-a", "repo-b"]);
  check($("restore-choice").open && $("restore-list").textContent.includes("repo-b"), "Project confirmation");
  $("restore-choice").close("cancel");
  check(!await ask, "Cancel project restore");
  const reply = document.createElement("div");
  const recovery = document.createElement("div");
  const sentRelays = [];
  await formatRelayReply(recovery, "Bilan prêt.RELAIS FIL-1: Test de reprise. FIN RELAIS", "", noop,
    items => sentRelays.push(...items));
  const draftCard = recovery.querySelector("details.outgoing-relay");
  check(draftCard?.open && !sentRelays.length && draftCard.querySelector("pre").textContent === "Test de reprise.", "Malformed relay preview");
  const sendRelay = draftCard.querySelector("button");
  check(sendRelay.textContent.includes("FIL-1"), "Recovery recipient");
  sendRelay.click();
  sendRelay.click();
  await tick();
  check(sentRelays.length === 1 && sentRelays[0].manual && !draftCard.querySelector("button"), "Explicit single relay recovery");
  checks.push("malformed relay recovery");
  const direct = relayMessage('SVLight · échange entre agents · Test\n\nConsigne interne\nMessage direct de l’utilisateur :\n"ok go"');
  check(direct?.querySelector("pre").textContent === "ok go" && direct.querySelector(".relay-protocol"),
    "Show the user's text before the coordinator instructions");
  let target;
  await formatAgentReply(reply, "[Installer](<C:/My Folder/demo.exe>) and \`notes.pdf\`", "C:/My Folder", (ref) => { target = ref; });
  check(reply.querySelectorAll(".external-file-action").length === 2, "External file actions");
  reply.querySelector(".path-link").click();
  check(!target.outside, "Default editor action");
  reply.querySelector(".external-file-action").click();
  check(target.outside && target.name.endsWith("demo.exe"), "External EXE action");
  check(reply.querySelector(".external-file-action").title.startsWith("Open outside SVLight"), "Translated external action");
  document.body.append(reply);
  trust(true);
  rightClick(reply.querySelectorAll(".path-link")[1]);
  pick("Open outside SVLight");
  check(target.outside && target.name === "notes.pdf", "PDF menu opened the wrong file");
  trust(false);
  rightClick(reply.querySelector(".path-link"));
  check(!options().some((item) => label(item) === "Open outside SVLight"), "Restricted menu offered external launch");
  key("Escape");
  reply.remove();
  checks.push("startup choices, translations and external links");
  check($("git-stash-message").placeholder === "Stash message", "Git placeholder in English");
  check($("toggle-codex").ariaLabel === "Start Codex", "Agent start label in English");
  status("Commit créé");
  check($("status").textContent === "Commit created", "Git status in English");
  report(new Error("Cet agent est occupé."));
  check($("status").textContent === "This agent is busy.", "Agent error in English");
  report(new Error("fatal: branch FR-test"));
  check($("status").textContent === "fatal: branch FR-test", "Preserve raw command output");
  rightClick(prompt);
  check(menu().ariaLabel === "Edit text" && label(options()[0]) === "Undo", "English labels missing");
  const light = getComputedStyle(menu()).backgroundColor;
  checkContrast(getComputedStyle(options()[0]).color, light, "context menu text");
  document.documentElement.dataset.theme = "dark";
  check(light !== getComputedStyle(menu()).backgroundColor, "Menu did not follow the theme");
  trust(true);
  const terminal = terminalPanel({ api, agentNames: {}, renderAgents: noop, addContext: noop, explain: noop });
  const record = await terminal.startTerminal("shell");
  const terminalMenu = $("terminal-selection-menu");
  try {
    await new Promise((resolve) => record.xterm.write("  GNU nano 8.0", resolve));
    rightClick(record.host);
    check(terminalMenu.matches(":popover-open") && !menu(), "Terminal did not take ownership of the menu");
    check(terminalMenu.textContent.includes("Nano"), "Nano actions are missing");
    check(!calls.some(([route]) => route === "terminal/input"), "Right-click sent input to the terminal");
    terminalMenu.hidePopover();
    record.xterm.focus();
    key("F10", document.activeElement, true);
    check(terminalMenu.matches(":popover-open"), "Shift+F10 did not reach xterm");
    check(!calls.some(([route]) => route === "terminal/input"), "Shift+F10 sent input to the terminal");
    terminalMenu.hidePopover();
    record.xterm.focus();
    key("ContextMenu", document.activeElement);
    check(terminalMenu.matches(":popover-open"), "The Menu key did not reach xterm");
    rightClick(document.activeElement);
    check(terminalMenu.matches(":popover-open"), "A second contextmenu dismissed the terminal menu");
    check(!calls.some(([route]) => route === "terminal/input"), "The Menu key sent input to the terminal");
    terminalMenu.hidePopover();
  } finally {
    terminal.removeTerminal(record);
  }
  checks.push("English, themes, xterm, and Nano");
  const members = [{ agent: "codex", id: "one" }, { agent: "claude", id: "two" }];
  const [from, to] = members.map(({ agent, id }) => JSON.stringify([agent, id]));
  localStorage.setItem("vslight.linkedThreads:relay-test", JSON.stringify([{ id: "test", name: "Test", members, notes: [],
    exchange: { paused: "user", timers: {}, journal: [], ready: [from, to],
      queue: [{ id: "held", kind: "relay", text: "Repeat", repeatHeld: true, from, to, at: Date.now() }] } }]));
  let decisionTest = false;
  const decisions = Array.from({ length: 5 }, (_, i) => ({ id: "question-" + i, from: to, question: "Review " + i }));
  decisions.push({ id: "closed", from: to, question: "Done", answer: "Yes" },
    ...[1, 2].map(i => ({ id: "close-" + i, from: to, question: "Close " + i, closeTarget: from, closeAlias: "FIL-1" })));
  const decisionGroup = { id: "pending", name: "Pending", members, notes: [], coordinator: to,
    exchange: { decisions, paused: "user", timers: {}, journal: [], queue: [], ready: [from, to] } };
  let mode = "main", writes = 0, closed = 0;
  const panel = linkedThreads({
    closureMode: () => mode,
    closeThread: () => { closed++; },
    api: async (route, body) => {
      if (route === "threads/store" && body.operation === "commit") {
        Object.assign(decisionGroup, structuredClone(body.groups.find(group => group.id === "pending")));
        return { revision: 1 + ++writes };
      }
      check(route === "threads/store" && body.operation === "read", "Unexpected decision write");
      await tick();
      return { revision: 1 + writes, groups: [decisionGroup, { id: "other", name: "Other", members: [], notes: [] }] };
    },
    scope: () => decisionTest ? JSON.stringify(["test", ""]) : "relay-test", current: noop, available: () => [],
    name: id => id, enabled: () => decisionTest, titlesChanged: noop, coordinatorPanes: () => [], report: error => { throw error; } });
  $("linked-threads").hidden = false;
  panel.render();
  check(!$("thread-held").hidden && $("thread-held").textContent.includes("(1)"), "Held relay count");
  get('[data-thread-view="members"]').click();
  check($("thread-limit").value === "60", "Relay limit default");
  $("thread-held").click();
  check(get("#thread-messages .relay-held").textContent.includes("FIL-2"), "Missing held relay recipient");
  checks.push("held relay indicator and group limit");
  decisionTest = true;
  document.activeElement?.blur();
  await panel.show();
  check($("agent-threads").dataset.pendingWorkers === "7", "Missing pending decision badge");
  check($("thread-group").value === "pending", "Expected group with pending questions");
  check(get('[data-thread-view="decisions"]').getAttribute("aria-pressed") === "true", "Decision view not selected");
  const cards = [...$("thread-messages").querySelectorAll("[data-decision]")];
  check(cards.length === 8 && cards.slice(0, 5).every(card => card.querySelector("textarea")), "Five questions must appear first");
  check(cards[5].dataset.decision.startsWith("close-") && cards[7].dataset.decision === "closed", "Closure and history order");
  const action = () => get('[data-decision="close-1"] button');
  check(/Délier uniquement|Unlink only/.test(action().textContent), "Main thread must offer unlink only");
  mode = "busy";
  panel.render();
  check(action().disabled, "Busy conversation must stay linked");
  mode = "close";
  panel.render();
  check(/Fermer et délier|Close and unlink/.test(action().textContent), "Secondary conversation can close");
  mode = "absent";
  await action().onclick();
  check(!writes && !closed, "Changed target must not close or unlink");
  panel.render();
  check(/Délier uniquement|Unlink only/.test(action().textContent), "Remote thread must offer unlink only");
  mode = "main";
  panel.render();
  await action().onclick();
  check(writes === 1 && !closed && decisionGroup.members.length === 1 && decisionGroup.members[0].id === "two", "Unlink without closing the service");
  const questionCard = get('[data-decision="question-0"]');
  await [...questionCard.querySelectorAll("button")].find(button => /^(Ignorer|Dismiss|Ignore)$/.test(button.textContent)).onclick();
  check(writes === 2 && decisionGroup.exchange.decisions.find(item => item.id === "question-0").ignored &&
    decisionGroup.exchange.queue.length === 0, "Dismiss a question without sending a reply");
  check(!get('[data-decision="question-0"]').querySelector("textarea"), "Dismissed question moved to history");
  checks.push("main and remote unlink, busy and stale closure guards");
  decisionTest = false;
  checks.push("pending decisions without coordinator tab after asynchronous load");
  return checks;
}
