export function workspaceLayout({ scope, tabsScope, snapshot, restore }) {
  let timer;
  let ready = false;
  let lastFiles;
  const key = () => "vslight.workspaceLayout:" + scope();
  const tabsKey = () => "vslight.tabs:" + tabsScope();
  function read(name) {
    try { return JSON.parse(localStorage.getItem(name) || "null"); }
    catch (error) { console.warn("Workspace layout:", error); return null; }
  }
  return {
    async load() {
      const layout = read(key());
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
        localStorage.setItem(key(), JSON.stringify(layout));
      } catch (error) { console.warn("Workspace layout:", error); }
    },
  };
}
