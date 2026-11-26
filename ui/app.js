import { projectNavigation } from "./project-navigation.js";
import { profileControls } from "./profiles.js";
import { $, element, button, status, report, confirmAction, query } from "./dom.js";
import { workspaceFiles } from "./workspace-files.js";
import { gitPanel } from "./git-panel.js";
import { terminalPanel } from "./terminal-panel.js";
import { codexPanel } from "./codex-panel.js";
import { initI18n } from "./i18n.js";
import { quickFiles } from "./quick-files.js";
import { turnReview } from "./turn-review.js";
import { workspaceLayout } from "./workspace-layout.js";
import { languageServices } from "./language-services.js";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createAcpPanel } from "./acp-panel.js";
import { editorActions } from "./editor-actions.js";
import { cachedSessions } from "./session-cache.js";
import { linkedThreads } from "./linked-threads.js";
import { subagents } from "./subagents.js";

let workspace;
let switchingWorkspace = false;
let sidebar = "files";
let activeAgent = "codex";
const terminalModes = new Set();
const agentNames = { claude: "Claude Code", codex: "Codex", vibe: "Mistral Vibe", opencode: "OpenCode", zcode: "ZCode" };
const terminalActions = {
  claude: [["Modèle", "/model"], ["Intensité", "/effort"], ["Boost", "/fast"], ["Compacter", "/compact"], ["Historique", "/resume"], ["Détails", "\x0f", "key"]],
  vibe: [["Modèle", "/model"], ["Intensité", "/thinking"], ["Compacter", "/compact"], ["Historique", "/resume"], ["Sortie des outils", "\x0f", "key"]],
  opencode: [["Modèle", "/models"], ["Intensité", "variant", "palette"], ["Boost", "speed", "palette"], ["Compacter", "compact", "palette"], ["Historique", "/sessions"]],
};

function updateTrust(trusted) {
  if (!workspace) return;
  workspace.trusted = trusted;
  $("workspace-restricted").hidden = trusted;
  $("workspace-trust").hidden = false;
  $("workspace-trust").textContent = trusted ? "Dossier fiable" : "Mode restreint";
  for (const id of ["open-shell", "new-terminal", "admin-terminal", "toggle-terminal", "toggle-codex", "vibe-toggle", "opencode-toggle", "claude-toggle", "launch-agent", "resume-agent", "commit"]) {
    $(id).disabled = !trusted;
  }
  if (!trusted) {
    codex.setCodex(false);
    for (const panel of acpPanels.values()) panel.stop();
    quickActions.close();
    for (const record of [...terminals.values()]) removeTerminal(record);
    showTerminal(false);
  }
  files.notebookStateChanged();
  lsp.stateChanged();
  refreshGit().catch(report);
}

async function changeWorkspaceTrust() {
  if (!workspace) return;
  try {
    const trusted = await api("workspace/trust", { trusted: !workspace.trusted });
    if (trusted !== workspace.trusted) updateTrust(trusted);
  } catch (error) { report(error); }
}

$("trust-folder").onclick = $("workspace-trust").onclick = changeWorkspaceTrust;

async function api(route, data) {
  const [name, search] = route.split("?", 2);
  const params = Object.fromEntries(new URLSearchParams(search));
  try {
    return await invoke("desktop_request", { route: name, params, body: data || {} });
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function selectSidebar(panel) {
  sidebar = panel;
  $("layout").classList.remove("sidebar-collapsed");
  $("sidebar-heading").textContent = { files: "Fichiers", search: "Recherche", git: "Git" }[panel];
  for (const tab of ["files", "search", "git"]) $(tab).hidden = panel !== tab;
  for (const node of $("sidebar-tabs").querySelectorAll("[data-panel]")) {
    node.classList.toggle("selected", node.dataset.panel === panel);
    node.setAttribute("aria-pressed", node.dataset.panel === panel);
  }
  if (panel === "git" && workspace) refreshGit().catch(report);
}

const terminal = terminalPanel({ api, agentNames, renderAgents, addContext: addEditorContext });
const { terminals, detailedAgents, startTerminal, removeTerminal, closeTerminal, showTerminal, waitForOpenCodePalette } = terminal;

function renderAgents() {
  savedLayout.schedule();
  threadPanel.render();
  childPanel.render();
  for (const node of $("agent-tabs").querySelectorAll("button")) {
    node.classList.toggle("selected", node.dataset.agent === activeAgent);
    const running = node.dataset.agent === "codex" ? codex.enabled :
      acpPanels.get(node.dataset.agent)?.running ||
      Array.from(terminals.values()).some((record) => record.kind === node.dataset.agent && !record.exited);
    node.classList.toggle("running", running);
    node.title = agentNames[node.dataset.agent] + " · " + (running ? "Actif" : "Arrêté");
    node.setAttribute("aria-pressed", String(node.dataset.agent === activeAgent));
  }
  $("codex").hidden = activeAgent !== "codex";
  const hasChat = acpPanels.has(activeAgent) && !terminalModes.has(activeAgent);
  for (const key of acpPanels.keys()) $(key + "-chat").hidden = !(hasChat && key === activeAgent);
  $("agent-terminal").hidden = activeAgent === "codex" || hasChat;
  $("agent-chat-mode").hidden = !acpPanels.has(activeAgent) || hasChat;
  $("agent-chat-mode").textContent = "Conversation " + agentNames[activeAgent];
  let running;
  for (const record of terminals.values()) {
    if (record.kind === "shell") continue;
    record.host.hidden = record.kind !== activeAgent;
    if (!record.host.hidden) running = record;
  }
  $("agent-launch").hidden = Boolean(running);
  $("terminal-agent-controls").hidden = !running;
  $("close-agent").textContent = running?.exited ? "Fermer" : "Arrêter";
  $("agent-name").textContent = agentNames[activeAgent];
  $("resume-agent").hidden = ["codex", "zcode"].includes(activeAgent);
  $("terminal-agent-install").hidden = activeAgent !== "zcode";
  $("resume-agent").textContent = activeAgent === "opencode" ? "Reprendre la dernière session" : "Reprendre une session";
  $("agent-detail-setting").hidden = !["vibe", "opencode"].includes(activeAgent);
  $("agent-detailed").checked = detailedAgents.has(activeAgent);
  const commands = running?.started && !running.exited ? terminalActions[running.kind] || [] : [];
  $("terminal-agent-actions").replaceChildren(...commands.map(([label, text, mode]) => button(
    label, async () => {
      running.xterm.focus();
      if (mode === "palette") {
        await running.send("\x10");
        if (!(await waitForOpenCodePalette(running.xterm))) {
          status(`Ouvre la palette OpenCode (Ctrl+P) et cherche « ${text} ».`);
          return;
        }
      }
      await running.send(text);
      if (mode !== "key") status(mode === "palette" ? "Choisis l’action dans la palette OpenCode." : `Valide ${text} dans le champ de l’agent.`);
    }, "", mode === "key" ? `${label} (Ctrl+O)` : mode === "palette" ? `Palette OpenCode · ${text}` : text,
  )));
}

function resizePanel(handle) {
  const panel = handle.dataset.resize;
  const prop = "--" + panel;
  const layout = $("layout");
  const horizontal = panel === "terminal";
  const direction = panel === "sidebar" ? 1 : -1;
  const currentSize = () => parseFloat(getComputedStyle(layout).getPropertyValue(prop));
  const update = (value) => {
    const maximum = horizontal ? layout.clientHeight - 120 : layout.clientWidth * .56;
    layout.style.setProperty(prop, Math.max(100, Math.min(maximum, value)) + "px");
  };
  handle.onpointerdown = (event) => {
    const start = horizontal ? event.clientY : event.clientX;
    const size = currentSize();
    handle.setPointerCapture(event.pointerId);
    handle.onpointermove = (move) => update(size + direction * ((horizontal ? move.clientY : move.clientX) - start));
    handle.onlostpointercapture = () => { handle.onpointermove = null; };
  };
  handle.onkeydown = (event) => {
    const delta = { ArrowLeft: -16, ArrowUp: -16, ArrowRight: 16, ArrowDown: 16 }[event.key];
    if (!delta) return;
    event.preventDefault();
    update(currentSize() + direction * delta);
  };
}

async function start() {
  await getCurrentWindow().onCloseRequested(async (event) => {
    event.preventDefault();
    if (switchingWorkspace || (dirtyFiles() && !(await confirmAction("Fermer cette fenêtre avec des modifications non enregistrées ?")))) return;
    savedLayout.save();
    switchingWorkspace = true;
    try {
      await api("window/close", {});
    } catch (error) {
      switchingWorkspace = false;
      report(error);
    }
  });
  await getCurrentWebviewWindow().listen("vslight-event", ({ payload: event }) => {
    if (event.type === "open-file-change") { files.diskChanged(event.names); return; }
    if (event.type.startsWith("notebook-")) { files.notebookEvent(event); return; }
    if (event.type.startsWith("lsp-")) { lsp.event(event); return; }
    if (event.type === "workspace-trust") {
      updateTrust(event.trusted);
      return;
    }
    if (event.type.endsWith("-subagent")) {
      childPanel.update(event.type.slice(0, -9), event.payload);
      return;
    }
    const acp = acpPanels.get(event.type.split("-")[0]);
    if (acp) {
      acp.handle(event);
      return;
    }
    terminal.handle(event);
    if (event.type === "codex" && codex.enabled) {
      const params = event.message.params;
      if (params?.item) childPanel.codex(params.threadId, params.item);
      codex.receive(event.message);
    }
    if (event.type === "codex-error") codex.message(event.text, "error");
    if (event.type === "codex-disconnected") {
      codex.setCodex(false);
      codex.message(event.text, "error");
    }
  });
  workspace = await api("info");
  $("admin-terminal").hidden = workspace?.platform !== "windows";
  $("review-toggle").disabled = !workspace;
  $("split-toggle").disabled = !workspace;
  files.reviewPanel.load();
  await profiles.load();
  document.title = [workspace ? `SVLight · ${workspace.name}` : "SVLight", profiles.active].filter(Boolean).join(" · ");
  for (const id of ["refresh", "open-shell", "new-terminal", "admin-terminal", "toggle-codex", "vibe-toggle", "opencode-toggle", "claude-toggle", "launch-agent", "resume-agent", "commit"]) {
    $(id).disabled = !workspace;
  }
  if (workspace) {
    updateTrust(workspace.trusted);
    await refreshFiles();
    await savedLayout.load();
  }
  else {
    $("commit-form").hidden = true;
    $("files").append(element("p", "Choisis un dossier de travail.", "group-label"));
    $("changes").append(element("p", "Choisis un dossier de travail.", "group-label"));
  }
  renderAgents();
}

$("save").onclick = () => files.save();
$("refresh").onclick = () => {
  if (sidebar === "search") {
    if ($("project-search-input").value) $("project-search-form").requestSubmit();
    return;
  }
  (sidebar === "git" ? refreshGit() : refreshFiles()).catch(report);
};
$("branch").onclick = () => selectSidebar("git");
$("sidebar-tabs").onclick = (event) => {
  const node = event.target.closest("[data-panel]");
  if (!node) return;
  const collapsed = $("layout").classList.contains("sidebar-collapsed");
  if (sidebar === node.dataset.panel && !collapsed) {
    $("layout").classList.add("sidebar-collapsed");
    node.classList.remove("selected");
    node.setAttribute("aria-pressed", "false");
  } else {
    selectSidebar(node.dataset.panel);
    if (sidebar === "search") $("project-search-input").focus();
  }
};
function setAgentsVisible(visible) {
  $("layout").classList.toggle("agents-collapsed", !visible);
  $("agents-show").hidden = visible;
  $("rail-agents").setAttribute("aria-expanded", String(visible));
  $("rail-agents").title = (visible ? "Masquer" : "Afficher") + " le panneau agents (Ctrl+Alt+B)";
}
$("rail-agents").onclick = () => setAgentsVisible($("layout").classList.contains("agents-collapsed"));
$("agents-hide").onclick = () => { setAgentsVisible(false); $("agents-show").focus(); };
$("agents-show").onclick = () => { setAgentsVisible(true); $("agents-hide").focus(); };
$("window-minimize").onclick = () => getCurrentWindow().minimize().catch(report);
$("window-maximize").onclick = () => getCurrentWindow().toggleMaximize().catch(report);
$("window-close").onclick = () => getCurrentWindow().close().catch(report);
$("agent-tabs").onclick = (event) => {
  const tab = event.target.closest("button[data-agent]");
  if (!tab) return;
  showAgentOverlay(null);
  activeAgent = tab.dataset.agent;
  renderAgents();
};
async function launchAgent(resume) {
  $("launch-agent").disabled = $("resume-agent").disabled = true;
  try {
    await startTerminal(activeAgent, resume);
  } catch (error) {
    report(error);
  } finally {
    $("launch-agent").disabled = $("resume-agent").disabled = false;
  }
}
$("launch-agent").onclick = () => launchAgent(false);
$("resume-agent").onclick = () => launchAgent(true);
$("agent-detailed").onchange = () => {
  if ($("agent-detailed").checked) detailedAgents.add(activeAgent);
  else detailedAgents.delete(activeAgent);
};
$("close-agent").onclick = () => {
  const terminal = Array.from(terminals.values()).find((record) => record.kind === activeAgent);
  if (terminal) closeTerminal(terminal);
};
$("new-window").onclick = () => api("window/new", {}).catch(report);
const dirtyFiles = () => Array.from(tabs.values()).some((tab) => tab.dirty || files.notebookHasDraft(tab.name));
function showWorkspaceMenu(open) {
  $("workspace-menu").hidden = !open;
  $("open-workspace").setAttribute("aria-expanded", String(open));
}
$("open-workspace").onclick = async () => {
  if (!$("workspace-menu").hidden) return showWorkspaceMenu(false);
  const recent = await api("workspace/recent", {}).catch((error) => { report(error); return []; });
  if (!recent.length) return openWorkspace();
  $("recent-workspaces").replaceChildren(...recent.map(({ path, name }) => {
    const item = button("", () => openWorkspace(path), "recent-workspace");
    item.title = path;
    item.append(element("span", name), element("small", path));
    return item;
  }));
  showWorkspaceMenu(true);
  $("recent-workspaces").firstElementChild.focus();
};
$("browse-workspace").onclick = () => openWorkspace();
$("workspace-menu").onkeydown = (event) => {
  if (event.key !== "Escape") return;
  showWorkspaceMenu(false);
  $("open-workspace").focus();
};
async function openWorkspace(path) {
  showWorkspaceMenu(false);
  const consequences = [
    dirtyFiles() ? "fermer les fichiers non enregistrés" : "",
    codex.enabled || [...acpPanels.values()].some((agent) => agent.running) || terminals.size || quickActions.running || files.notebookRunning() || lsp.running()
      ? "arrêter les sessions de cette fenêtre" : "",
  ].filter(Boolean);
  if (consequences.length && !(await confirmAction("Changer de dossier et " + consequences.join(" et ") + " ?"))) return;
  $("open-workspace").disabled = true;
  try {
    savedLayout.save();
    if (await api("workspace/open", path ? { path } : {})) {
      switchingWorkspace = true;
      location.reload();
    }
  } catch (error) {
    report(error);
  } finally {
    $("open-workspace").disabled = false;
  }
}
document.querySelectorAll("[data-resize]").forEach(resizePanel);
document.addEventListener("keydown", (event) => {
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === "KeyZ" &&
      !$("line-wrap").hidden && !event.target.closest(".xterm")) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) $("line-wrap").click();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.code === "KeyP" &&
      workspace && !event.target.closest(".xterm")) {
    event.preventDefault();
    event.stopPropagation();
    quickOpen.show();
    return;
  }
  if (event.ctrlKey && event.altKey && !event.shiftKey && event.code === "KeyB") {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) $("rail-agents").click();
    return;
  }
  if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
  const key = event.key.toLowerCase();
  const handler = key === "f" ? searchProject
    : (key === "v" || event.code === "KeyV") && event.target.closest("#code") && isMarkdown(tabs.get(files.activeFile)?.name)
      ? openMarkdownPreview : null;
  if (!handler) return;
  event.preventDefault();
  event.stopPropagation();
  handler();
}, { capture: true });
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    save();
  }
});
$("markdown-open").onclick = () => files.openMarkdownPreview();
document.addEventListener("pointerdown", (event) => {
  for (const panel of document.querySelectorAll("details.agent-settings[open], #editor-action-settings[open], #profiles-menu[open]")) {
    if (!panel.contains(event.target)) panel.open = false;
  }
  if (!$("workspace-menu").hidden && !event.target.closest(".rail-menu")) showWorkspaceMenu(false);
});
window.addEventListener("beforeunload", (event) => {
  savedLayout.save();
  if (!switchingWorkspace && dirtyFiles()) event.preventDefault();
});
for (const key of ["opencode", "claude"]) {
  const view = $("vibe-chat").cloneNode(true);
  view.id = key + "-chat";
  const name = agentNames[key];
  for (const node of view.querySelectorAll("[id], [aria-controls], [title], [aria-label], [placeholder]")) {
    for (const attribute of ["id", "aria-controls", "title", "aria-label", "placeholder"]) {
      const value = node.getAttribute(attribute);
      if (value) node.setAttribute(attribute, value.replaceAll("Vibe", name).replaceAll("vibe-", key + "-"));
    }
  }
  $("vibe-chat").after(view);
  $(key + "-empty").querySelector("h2").textContent = name;
  $(key + "-terminal-mode").textContent = "Terminal " + name;
  $(key + "-terminal-mode").hidden = key === "claude";
}
const acpPanels = new Map(["vibe", "opencode", "claude"].map((key) => {
  $(key + "-terminal-mode").onclick = () => {
    terminalModes.add(key);
    renderAgents();
  };
  return [key, createAcpPanel({
    key, name: key === "vibe" ? "Vibe" : agentNames[key],
    api, report, root: () => workspace.root, sessionScope, canUseTerminal: () => !profiles.active,
    openReference: (...args) => files.openReference(...args), changed: renderAgents,
    withMentions: (text) => quickOpen.withMentions(text),
    reviews: () => reviews,
    modelsChanged: (agent, models) => quickActions.models(agent, models),
    turnFinished: () => refreshGit().catch(report),
  })];
}));
$("agent-chat-mode").onclick = () => {
  terminalModes.delete(activeAgent);
  renderAgents();
};

function sessionScope() {
  return JSON.stringify([workspace?.root || "", profiles.active]);
}

function addEditorContext(agent, text) {
  activeAgent = agent;
  terminalModes.delete(agent);
  setAgentsVisible(true);
  renderAgents();
  if (agent !== "codex") {
    if (!acpPanels.get(agent).addContext(text)) {
      status("Contexte prêt. Ouvre " + agentNames[agent] + " avec ▶ pour retrouver le brouillon.");
    }
    return;
  }
  codex.addContext(text);
}

const lsp = languageServices({ api, trusted: () => Boolean(workspace?.trusted) });
const { searchProject, semanticNavigation } = projectNavigation({ api, files: () => files, workspace: () => workspace, lsp,
  openReference: (...args) => files.openReference(...args), showSearch: () => selectSidebar("search"),
});
const files = workspaceFiles({ api, workspace: () => workspace, searchProject, semanticNavigation, lsp,
  layoutChanged: () => savedLayout.schedule(),
  quickAction: (...args) => quickActions.open(...args), refreshGit,
  async sendReview(member, text) {
    await openLinkedConversation(member);
    addEditorContext(member.agent, text);
  },
});
const { tabs, save, selectFile, refreshFiles, openReference, openMarkdownPreview, isMarkdown } = files;
const quickOpen = quickFiles({ api, open: files.openFile, canOpen: () => Boolean(workspace),
  recent: () => [...tabs.values()].filter((tab) => tab.state).map(({ name }) => name).reverse(),
  async read(name) { return tabs.get(name)?.state?.sliceDoc() ?? (await api("file" + query({ name }))).text; },
});
for (const id of ["prompt", ...[...acpPanels.keys()].map((key) => key + "-prompt")]) quickOpen.bindMentions($(id));
const git = gitPanel({ api, workspace: () => workspace, files, dirty: dirtyFiles });
function refreshGit() { return git.refresh(); }
const reviews = turnReview({ api, enabled: () => Boolean(workspace?.trusted && workspace.gitEnabled),
  files, gitChanged: refreshGit, names: agentNames });
const codex = codexPanel({ api, workspace: () => workspace, isActive: () => activeAgent === "codex",
  withMentions: quickOpen.withMentions, reviews,
  models: (...args) => quickActions.models(...args), openReference, refreshGit, renderAgents, sessionScope,
  showDiff(id, diff) { tabs.set(id, { title: "Diff Codex", name: "Diff Codex", diff }); selectFile(id); },
});

const quickActions = editorActions({
  api, status, addToChat: addEditorContext, apply: (...args) => files.apply(...args),
});
const profiles = profileControls({ api, workspace: () => workspace, agentNames, selectedAgent: () => activeAgent,
  agentRunning: (key) => key === "codex" ? codex.enabled : acpPanels.get(key)?.running, dirtyFiles,
  hasProcesses: () => codex.enabled || [...acpPanels.values()].some((agent) => agent.running) ||
    quickActions.running || terminals.size || files.notebookRunning() || lsp.running(),
  beforeChange: () => savedLayout.save(), reload() { switchingWorkspace = true; location.reload(); },
});
const lastThreads = {};
const panelWidths = ["sidebar", "agents", "terminal"];
const savedLayout = workspaceLayout({
  scope: () => JSON.stringify([sessionScope(), getCurrentWindow().label]),
  snapshot() {
    const layout = $("layout");
    if (codex.current) lastThreads.codex = codex.current;
    for (const [agent, panel] of acpPanels) if (panel.current) lastThreads[agent] = panel.current;
    return { files: files.snapshotLayout(), activeAgent, threads: lastThreads, sidebar,
      sidebarHidden: layout.classList.contains("sidebar-collapsed"),
      agentsHidden: layout.classList.contains("agents-collapsed"), terminal: !$("terminal-panel").hidden,
      widths: Object.fromEntries(panelWidths.map((name) => [name, parseFloat(getComputedStyle(layout).getPropertyValue("--" + name))])),
    };
  },
  async restore(saved) {
    if (Object.hasOwn(agentNames, saved.activeAgent)) activeAgent = saved.activeAgent;
    for (const agent of ["codex", ...acpPanels.keys()]) {
      const id = saved.threads?.[agent];
      if (typeof id === "string") {
        lastThreads[agent] = id;
        (agent === "codex" ? codex : acpPanels.get(agent)).prefer(id);
      }
    }
    const layout = $("layout");
    for (const name of panelWidths) {
      const value = saved.widths?.[name];
      if (value >= 100 && value <= 1800) layout.style.setProperty("--" + name, value + "px");
    }
    setAgentsVisible(!saved.agentsHidden);
    showTerminal(Boolean(workspace.trusted && saved.terminal));
    if (["files", "search", "git"].includes(saved.sidebar)) selectSidebar(saved.sidebar);
    if (saved.sidebarHidden) {
      layout.classList.add("sidebar-collapsed");
      for (const item of $("sidebar-tabs").querySelectorAll("[data-panel]")) {
        item.classList.remove("selected");
        item.setAttribute("aria-pressed", "false");
      }
    }
    await files.restoreLayout(saved.files);
  },
});
new MutationObserver(() => savedLayout.schedule()).observe($("layout"), { attributes: true, attributeFilter: ["style", "class"] });
document.addEventListener("pointerup", () => savedLayout.schedule());
document.addEventListener("keyup", () => savedLayout.schedule());
function currentConversation() {
  const sessions = activeAgent === "codex" ? codex.sessions : acpPanels.get(activeAgent);
  return sessions?.current ? { agent: activeAgent, id: sessions.current, title: sessions.title } : null;
}

async function openLinkedConversation(member) {
  if (!workspace?.trusted) throw Error("Ce dossier est en mode restreint.");
  const linkedScope = sessionScope();
  const panel = acpPanels.get(member.agent);
  if (member.agent === "codex") {
    if (!codex.enabled || codex.busy()) throw Error("Démarre Codex et attends la fin de son action.");
    await codex.openSession(member.id, false, member.title);
    if (codex.current !== member.id) throw Error("Impossible d’ouvrir ce fil.");
  } else {
    if (!panel) throw Error("Cet agent ne fournit pas de fils structurés.");
    await panel.openLinked(member.id, member.title);
  }
  if (!workspace?.trusted || sessionScope() !== linkedScope ||
      (member.agent === "codex" ? codex.current !== member.id : panel.current !== member.id)) {
    throw Error("Le fil ou son accès a changé. Ouvre de nouveau la passation.");
  }
  activeAgent = member.agent;
  terminalModes.delete(member.agent);
  showAgentOverlay(null);
  renderAgents();
  const prompt = $(member.agent === "codex" ? "prompt" : member.agent + "-prompt");
  prompt.focus();
}

function linkedAgentBusy(member) {
  return member.agent === "codex"
    ? codex.busy() || $("toggle-codex").disabled
    : acpPanels.get(member.agent)?.busy;
}

async function deliverLinked(member, text, canStart, stillActive) {
  if (!stillActive()) throw Error("Échange suspendu.");
  if (member.agent !== "codex") {
    const panel = acpPanels.get(member.agent);
    if (!panel) throw Error("Cet agent ne fournit pas de fils structurés.");
    return panel.deliver(member.id, member.title, text, canStart, stillActive);
  }
  return codex.deliver(member, text, canStart, stillActive);
}

const threadPanel = linkedThreads({
  scope: sessionScope, current: currentConversation, open: openLinkedConversation,
  enabled: () => Boolean(workspace?.trusted) && !switchingWorkspace,
  deliver: deliverLinked, busy: linkedAgentBusy,
  available: () => {
    const entries = new Map();
    for (const agent of ["codex", ...acpPanels.keys()]) {
      for (const { id, title } of cachedSessions(sessionScope(), agent)) {
        entries.set(JSON.stringify([agent, id]), { agent, id, title });
      }
      const panel = agent === "codex" ? codex.sessions : acpPanels.get(agent);
      if (panel.current) entries.set(JSON.stringify([agent, panel.current]), { agent, id: panel.current, title: panel.title });
    }
    return [...entries.values()];
  },
  name: (key) => agentNames[key] || key, report,
});
const childPanel = subagents({ current: currentConversation, panel: $("subagent-panel"), list: $("subagent-list") });
const overlays = { "linked-threads": "agent-threads", "subagent-panel": "rail-subagents" };
function showAgentOverlay(id) {
  for (const [panel, button] of Object.entries(overlays)) {
    $(panel).hidden = panel !== id;
    $(button).setAttribute("aria-expanded", String(panel === id));
  }
  if (!id) return;
  setAgentsVisible(true);
  threadPanel.render();
  childPanel.render();
}
for (const [panel, button] of Object.entries(overlays)) {
  $(button).onclick = () => showAgentOverlay($(panel).hidden ? panel : null);
  const close = () => { showAgentOverlay(null); $(button).focus(); };
  $(panel).querySelector("[data-close-overlay]").onclick = close;
  $(panel).addEventListener("keydown", (event) => {
    if (event.key === "Escape" && event.target.tagName !== "SELECT") close();
  });
}
initI18n();
start().catch(report);
