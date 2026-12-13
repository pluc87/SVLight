import { $, status, report, confirmAction } from "./dom.js";
import { t } from "./i18n.js";
import { cliUpdateNotice, updateAvailable } from "./cli-updates.js";

export function profileControls({ api, workspace, agentNames, agentRunning, selectedAgent, dirtyFiles, hasProcesses, beforeChange, reload }) {
  let activeProfile = "";
  let identityRevision = 0;
  let requestedAgent;
  let zcodeLoginPending = false;
  let zcodeLoginStatus = "";
  const upgrading = new Set();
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
      await beforeChange();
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
    const latest = $("profile-latest-version");
    const upgrade = $("profile-upgrade");
    const revision = ++identityRevision;
    const visible = () => revision === identityRevision && $("profiles-menu").open && $("profiles-agent").value === key;
    version.textContent = "";
    latest.textContent = "";
    latest.classList.remove("update-available");
    upgrade.hidden = true;
    label.textContent = agentNames[key] + " · " + (activeProfile || "Compte par défaut");
    $("profile-login").disabled = !workspace()?.trusted || agentRunning(key) || (key === "zcode" && zcodeLoginPending);
    $("profile-login").textContent = t(key === "zcode" ? "Se connecter à Z.ai…" : "Se connecter…");
    if (key === "zcode" && zcodeLoginStatus) label.textContent = agentNames[key] + " · " + zcodeLoginStatus;
    if (!workspace()?.trusted) return;
    const local = api("profile/version", { agent: key }).then((info) => {
      if (visible()) version.textContent = info.version + " · " + info.source;
      return info;
    }).catch(() => {
      if (visible()) version.textContent = t("Version indisponible");
      return null;
    });
    const published = api("profile/latest-version", { agent: key });
    Promise.all([local, published]).then(([installed, { version: available }]) => {
      if (!visible()) return;
      const update = Boolean(installed && updateAvailable(installed.version, available));
      latest.textContent = t(update ? "Mise à jour disponible" : "Dernière version stable") + " · " + available;
      latest.classList.toggle("update-available", update);
      upgrade.hidden = !update || installed.updatable !== true;
      upgrade.disabled = upgrading.has(key) || agentRunning(key);
      const standalone = key === "codex" && installed?.source === "Extension VS Code";
      upgrade.textContent = t(upgrading.has(key) ? "Mise à jour en cours…"
        : standalone ? "Installer la CLI stable" : "Mettre à jour");
      upgrade.title = agentRunning(key) ? t("Arrête l’agent avant de mettre à jour sa CLI.")
        : standalone ? t("Installe Codex via npm pour l’utiliser dans SVLight.") : "";
    }).catch(() => {
      if (visible()) latest.textContent = t("Catalogue de versions indisponible");
    });
    try {
      const account = await api("profile/identity", { agent: key });
      if (!visible()) return;
      const identity = account?.email || (account?.connected === false ? "Non connecté"
        : account?.method || (account?.connected ? "Connecté" : key === "codex" ? "Démarre Codex pour afficher le compte" : ""));
      if (identity && !(key === "zcode" && zcodeLoginPending)) label.textContent = agentNames[key] + " · " + t(identity);
    } catch (error) {
      if (visible()) label.textContent = agentNames[key] + " · Compte indisponible";
    }
  };
  $("profiles-menu").ontoggle = () => {
    if (!$("profiles-menu").open) { identityRevision++; return; }
    $("profiles-agent").value = requestedAgent || selectedAgent();
    requestedAgent = undefined;
    loadProfiles().catch(report);
    renderProfileIdentity();
  };
  $("profiles-agent").onchange = renderProfileIdentity;
  $("profile-upgrade").onclick = async () => {
    const agent = $("profiles-agent").value;
    if (upgrading.has(agent) || agentRunning(agent)) return;
    upgrading.add(agent);
    $("profile-upgrade").disabled = true;
    $("profile-upgrade").textContent = t("Mise à jour en cours…");
    try {
      const result = await api("profile/upgrade", { agent });
      status(agentNames[agent] + " · " + result.version);
    } catch (error) { report(error); }
    finally {
      upgrading.delete(agent);
      if ($("profiles-menu").open && $("profiles-agent").value === agent) renderProfileIdentity();
    }
  };
  $("agent-install").onclick = () => api("agent/install", { agent: $("profiles-agent").value }).catch(report);
  $("terminal-agent-install").onclick = () => api("agent/install", { agent: "zcode" }).catch(report);
  function showZCodeLogin(message, error = false) {
    zcodeLoginStatus = t(message);
    if ($("profiles-agent").value === "zcode") $("profile-identity").textContent = agentNames.zcode + " · " + zcodeLoginStatus;
    status(zcodeLoginStatus, error);
  }

  $("profile-login").onclick = async () => {
    const agent = $("profiles-agent").value;
    if (agent !== "zcode") {
      try {
        await api("profile/login", { agent });
        status("Fenêtre de connexion ouverte pour le profil " + (activeProfile || "par défaut") + ".");
      } catch (error) { report(error); }
      return;
    }
    await connectZCode().catch(() => {});
  };

  async function connectZCode() {
    const agent = "zcode";
    if (zcodeLoginPending) throw Error(t("Une connexion Z.ai est déjà en cours."));
    zcodeLoginPending = true;
    $("profile-login").disabled = true;
    showZCodeLogin("Ouverture de la connexion Z.ai…");
    try {
      await api("profile/login", { agent });
      const account = await api("profile/identity", { agent }).catch(() => null);
      showZCodeLogin(account?.method || "Connexion Z.ai terminée dans le navigateur.");
    } catch (error) {
      showZCodeLogin(error.message, true);
      throw error;
    }
    finally {
      zcodeLoginPending = false;
      if ($("profiles-agent").value === "zcode") $("profile-login").disabled = !workspace()?.trusted || agentRunning("zcode");
    }
  }
  const checkForUpdates = cliUpdateNotice({ api, workspace, agentNames, openProfiles(agent) {
    const menu = $("profiles-menu");
    if (menu.open) {
      $("profiles-agent").value = agent;
      renderProfileIdentity();
    } else {
      requestedAgent = agent;
      menu.open = true;
    }
  } });
  return {
    load: loadProfiles, checkForUpdates, connectZCode, get active() { return activeProfile; },
    zcodeLoginBrowser() {
      if (zcodeLoginPending) showZCodeLogin("Valide la connexion Z.ai dans ton navigateur.");
    },
  };
}
