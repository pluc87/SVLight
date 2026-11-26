export function workspaceLayout({ scope, snapshot, restore }) {
  let timer;
  let ready = false;
  const key = () => "vslight.workspaceLayout:" + scope();
  return {
    async load() {
      try {
        const saved = JSON.parse(localStorage.getItem(key()) || "null");
        if (saved) await restore(saved);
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
      try { localStorage.setItem(key(), JSON.stringify(snapshot())); }
      catch (error) { console.warn("Workspace layout:", error); }
    },
  };
}
