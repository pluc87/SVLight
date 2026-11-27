import { $, status, report, confirmAction } from "./dom.js";

export function profileControls({ api, workspace, agentNames, agentRunning, selectedAgent, dirtyFiles, hasProcesses, beforeChange, reload }) {
  let activeProfile = "";
  async function loadProfiles() {
    const { names, active } = await api("profile/list");
    activeProfile = active;
    $("profiles-select").replaceChildren(new Option("Compte par défaut", ""), ...names.map((name) => new Option(name, name)));
    $("profiles-select").value = active;
    const restricted = workspace()?.trusted === false;
    $("profiles-select").disabled = restricted;
    for (const control of $("profiles-create").elements) control.disabled = restricted;
    $("profiles-menu").querySelector("summary").title = active ? "Profil : " + active : "Compte par défaut";
    for (const key of ["vibe", "opencode"]) $(key + "-terminal-mode").hidden = Boolean(active) || agentRunning(key);
  }

  async function changeProfile(id, create) {
    if (id === activeProfile && !create) return;
    if (dirtyFiles()) {
      status("Enregistre les fichiers modifiés avant de changer de profil.", true);
      $("profiles-select").value = activeProfile;
      return;
    }
    if ((hasProcesses())
        && !(await confirmAction("Changer de profil et arrêter les sessions de cette fenêtre ?"))) {
      $("profiles-select").value = activeProfile;
      return;
    }
    try {
      beforeChange();
      await api("profile/select", { id, create });
      reload();
    } catch (error) {
      $("profiles-select").value = activeProfile;
      report(error);
    }
  }

  $("profiles-select").onchange = (event) => changeProfile(event.target.value, false);
  $("profiles-create").onsubmit = (event) => {
    event.preventDefault();
    changeProfile($("profiles-name").value.trim(), true);
  };
  async function renderProfileIdentity() {
    const key = $("profiles-agent").value;
    const label = $("profile-identity");
    const version = $("profile-version");
    version.textContent = "";
    label.textContent = agentNames[key] + " · " + (activeProfile || "Compte par défaut");
    $("profile-login").hidden = key === "zcode";
    $("profile-login").disabled = !workspace()?.trusted || agentRunning(key);
    if (!workspace()?.trusted) return;
    api("profile/version", { agent: key }).then((info) => {
      if ($("profiles-menu").open && $("profiles-agent").value === key) {
        version.textContent = info.version + " · " + info.source;
        version.title = "Utilise le canal d’installation indiqué pour les mises à jour.";
      }
    }).catch(() => {
      if ($("profiles-menu").open && $("profiles-agent").value === key) version.textContent = "Version indisponible";
    });
    try {
      const account = await api("profile/identity", { agent: key });
      if (key !== $("profiles-agent").value || !$("profiles-menu").open) return;
      const identity = account?.email || (account?.connected === false ? "Non connecté"
        : account?.method || (account?.connected ? "Connecté" : key === "codex" ? "Démarre Codex pour afficher le compte" : ""));
      if (identity) label.textContent = agentNames[key] + " · " + identity;
    } catch (error) {
      label.textContent = agentNames[key] + " · Compte indisponible";
    }
  };
  $("profiles-menu").ontoggle = () => {
    if (!$("profiles-menu").open) return;
    $("profiles-agent").value = selectedAgent();
    loadProfiles().catch(report);
    renderProfileIdentity();
  };
  $("profiles-agent").onchange = renderProfileIdentity;
  $("agent-install").onclick = () => api("agent/install", { agent: $("profiles-agent").value }).catch(report);
  $("terminal-agent-install").onclick = () => api("agent/install", { agent: "zcode" }).catch(report);
  $("profile-login").onclick = () => api("profile/login", { agent: $("profiles-agent").value })
    .then(() => status("Fenêtre de connexion ouverte pour le profil " + (activeProfile || "par défaut") + "."))
    .catch(report);
  return { load: loadProfiles, get active() { return activeProfile; } };
}
