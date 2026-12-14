export function workspaceLayout({ scope, legacyScope, tabsScope, snapshot, restore }) {
  let timer;
  let ready = false;
  let lastFiles;
  const key = () => "vslight.workspaceLayout:" + scope();
  const tabsKey = () => "vslight.tabs:" + tabsScope();
  function read(name) {
    try { return JSON.parse(localStorage.getItem(name) || "null"); }
    catch (error) { console.warn("Workspace layout:", error); return null; }
  }
  function lastLayout() {
    const stored = read(key());
    if (stored) return stored;
    const legacy = legacyScope && read("vslight.workspaceLayout:" + legacyScope());
    if (legacy) return legacy;
    const prefix = "vslight.workspaceLayout:" + JSON.stringify([tabsScope()]).slice(0, -1) + ",";
    let newest;
    for (let index = 0; index < localStorage.length; index++) {
      const name = localStorage.key(index);
      if (!name?.startsWith(prefix)) continue;
      const candidate = read(name);
      if (candidate && (!newest || (candidate.savedAt || 0) > (newest.savedAt || 0))) newest = candidate;
    }
    return newest;
  }
  return {
    async load() {
      const layout = lastLayout();
      const sharedFiles = read(tabsKey());
      const files = Array.isArray(sharedFiles?.tabs) ? sharedFiles : layout?.files;
      try {
        if (layout || files) await restore({ ...layout, files });
        // Only this window’s tab changes should overwrite the shared session.
        if (Array.isArray(sharedFiles?.tabs)) lastFiles = JSON.stringify(snapshot().files);
      } catch (error) { console.warn("Workspace layout:", error); }
      finally { ready = true; }
    },
    schedule() {
      if (!ready || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        this.save();
      }, 600);
    },
    save() {
      if (!ready) return;
      try {
        const { files, ...layout } = snapshot();
        const serialized = JSON.stringify(files);
        if (serialized !== lastFiles) {
          localStorage.setItem(tabsKey(), serialized);
          lastFiles = serialized;
        }
        localStorage.setItem(key(), JSON.stringify({ ...layout, savedAt: Date.now() }));
      } catch (error) { console.warn("Workspace layout:", error); }
    },
  };
}
