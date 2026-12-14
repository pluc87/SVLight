import { t } from "./i18n.js";
import { migrateGroups, rollbackGroups } from "./thread-delivery.js";

export function threadStore({ api, key, enabled, normalize, changed, report }) {
  let cache;
  const snapshot = (storage) => cache?.storage === storage ? cache : undefined;
  const active = (storage) => storage === key() && enabled();
  function checkScope(storage) {
    if (!active(storage)) throw Error(t("Le dossier ou le profil des fils liés a changé.", "The linked threads workspace or profile changed."));
  }
  const call = (storage, body) => {
    checkScope(storage);
    return api("threads/store", { ...body, scope: JSON.parse(storage.slice("vslight.linkedThreads:".length)) });
  };
  const decode = (raw) => {
    const groups = JSON.parse(raw ?? "[]");
    if (!Array.isArray(groups) || groups.some((group) => !Array.isArray(group?.members) || !Array.isArray(group.notes))) {
      throw Error(t("Le format des fils liés est illisible.", "The linked threads data is unreadable."));
    }
    groups.forEach(normalize);
    return groups;
  };
  const legacy = (storage) => localStorage.getItem(storage + ":before-rust") ?? localStorage.getItem(storage);
  const read = (storage = key()) => snapshot(storage)?.groups ?? decode(legacy(storage));

  function install(storage, revision, groups) {
    if (!active(storage)) return;
    cache = { storage, revision, groups };
    try { changed(); } catch (error) { report(error); }
  }

  async function commit(storage, revision, groups) {
    const result = await call(storage, { operation: "commit", revision, groups });
    if (result.conflict) return false;
    install(storage, result.revision, groups);
    try { localStorage.setItem(storage + ":revision", String(result.revision)); }
    catch { /* The durable revision can also be found by polling. */ }
    return true;
  }

  async function load(storage) {
    const known = snapshot(storage);
    const result = await call(storage, { operation: "read", revision: known?.revision });
    checkScope(storage);
    if (result?.unchanged) return known;
    if (result) {
      const groups = decode(JSON.stringify(result.groups));
      install(storage, result.revision, groups);
      return { revision: result.revision, groups };
    }
    const original = legacy(storage);
    if (original === null) return { revision: 0, groups: [] };
    const groups = migrateGroups(decode(original));
    // Freeze the old reader before enabling dispatch. If the IPC write fails,
    // a later startup can still migrate the exact input from the backup.
    if (localStorage.getItem(storage + ":before-rust") === null) localStorage.setItem(storage + ":before-rust", original);
    localStorage.setItem(storage, JSON.stringify(rollbackGroups(groups)));
    if (await commit(storage, 0, groups)) return { revision: 1, groups };
    const saved = await call(storage, { operation: "read" });
    if (!saved) throw Error(t("La migration des fils liés est incomplète.", "Linked threads migration is incomplete."));
    const restored = decode(JSON.stringify(saved.groups));
    install(storage, saved.revision, restored);
    return { revision: saved.revision, groups: restored };
  }

  function locked(storage, task) {
    if (!navigator.locks) throw Error(t("Le partage entre fenêtres est indisponible dans cette WebView.",
      "Sharing between windows is unavailable in this webview."));
    return navigator.locks.request(storage + ":store", task);
  }

  return {
    read,
    refresh(storage = key()) {
      if (active(storage)) return locked(storage, () => active(storage) && load(storage));
    },
    mutate(storage, id, change) {
      return locked(storage, async () => {
        const { revision, groups: previous } = await load(storage);
        checkScope(storage);
        const groups = structuredClone(previous);
        const result = await change(groups.find((group) => group.id === id), groups);
        if (JSON.stringify(groups) !== JSON.stringify(previous) && !await commit(storage, revision, groups)) {
          await load(storage);
          throw Error(t("Les fils liés ont changé dans une autre fenêtre. Réessaie.", "Linked threads changed in another window. Try again."));
        }
        return result;
      });
    },
  };
}
