const prefix = "vslight.activeConversations:";
const limit = 10;
const identity = ({ agent, id }) => JSON.stringify([agent, id]);

function read(key) {
  try {
    const records = JSON.parse(localStorage.getItem(key) || "null");
    return Array.isArray(records) ? records.filter((item) =>
      typeof item?.agent === "string" && typeof item.id === "string" && item.id.length <= 512).slice(0, limit) : null;
  } catch { return null; }
}

export function activeConversations({ api, scope, snapshot, resume }) {
  let observed;
  let held = false;
  const withLock = (key, write) => navigator.locks ? navigator.locks.request(key, write) : Promise.resolve().then(write);
  const writeLocal = (key, records) => {
    try { localStorage.setItem(key, JSON.stringify(records)); }
    catch (error) { console.warn(error); }
  };
  const readDisk = () => api("conversations/load").catch((error) => { console.warn(error); return null; });
  async function commit(key, update) {
    return withLock(key, async () => {
      if (key !== prefix + scope()) return;
      const records = update(read(key) ?? await readDisk() ?? []);
      writeLocal(key, records);
      if (key === prefix + scope()) await api("conversations/save", { records });
    });
  }
  function save(force = false) {
    if (!observed) return;
    const key = prefix + scope();
    const current = snapshot();
    const previous = observed;
    if (!force && JSON.stringify(previous) === JSON.stringify(current)) return;
    observed = current;
    return commit(key, (records) => {
      const merged = new Map(records.map((item) => [identity(item), item]));
      for (const item of previous) merged.delete(identity(item));
      for (const item of current) merged.set(identity(item), item);
      return [...merged.values()].slice(-limit);
    });
  }
  return {
    save() { save()?.catch(console.warn); },
    checkpoint: () => save(true),
    track() { observed ??= []; this.save(); },
    async forget(member) {
      const key = prefix + scope();
      const id = identity(member);
      await commit(key, (records) => records.filter((item) => identity(item) !== id));
    },
    load(fallback = []) {
      if (held || observed) return Promise.resolve();
      const key = prefix + scope();
      const prepare = async () => {
        const stored = read(key) ?? await readDisk();
        const candidates = stored ?? fallback;
        observed = candidates.slice(0, limit);
        const previous = observed;
        observed = undefined;
        try { await resume(previous); }
        finally {
          observed = previous;
          await save(true);
        }
      };
      if (!navigator.locks) return prepare();
      return new Promise((resolve) => {
        navigator.locks.request(key + ":window", { ifAvailable: true }, async (lock) => {
          if (!lock) { observed = snapshot(); resolve(); return; }
          held = true;
          try { await prepare(); }
          finally { resolve(); }
          await new Promise((done) => window.addEventListener("pagehide", done, { once: true }));
        }).catch((error) => { console.warn(error); resolve(); });
      });
    },
  };
}

export function projectsWithActiveConversations() {
  const projects = new Set();
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key) continue;
      let scope;
      if (key.startsWith(prefix) && read(key)?.length) scope = key.slice(prefix.length);
      else if (key.startsWith("vslight.workspaceLayout:")) {
        const [candidate] = JSON.parse(key.slice("vslight.workspaceLayout:".length));
        if (read(prefix + candidate) !== null) continue;
        const layout = JSON.parse(localStorage.getItem(key) || "null");
        const groups = JSON.parse(localStorage.getItem("vslight.linkedThreads:" + candidate) || "[]");
        if (groups.some((group) => group.exchange && !group.exchange.paused &&
            group.members.some(({ agent, id, paused }) => !paused && layout?.threads?.[agent] === id))) scope = candidate;
      }
      if (!scope) continue;
      const [root] = JSON.parse(scope);
      if (typeof root === "string" && root) projects.add(root);
    }
  } catch (error) { console.warn(error); }
  return projects;
}
