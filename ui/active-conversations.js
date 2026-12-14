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

function normalize(records) {
  const identities = new Set();
  const selected = new Set();
  return records.filter((item) => {
    const key = identity(item);
    if (identities.has(key)) return false;
    identities.add(key);
    return true;
  }).map((item) => {
    const current = Boolean(item.selected) && !selected.has(item.agent);
    if (current) selected.add(item.agent);
    return { ...item, selected: current };
  });
}

// Keep failed or paused restore candidates in their former position whenever
// there is room. The visible tabs always follow the current strip order.
function withUnavailable(current, unavailable, previous) {
  const records = current.slice();
  let next = records.length;
  for (const item of previous.slice().reverse()) {
    const key = identity(item);
    if (unavailable.has(key) && records.length < limit) {
      records.splice(next, 0, item);
    } else {
      const index = records.findIndex((entry) => identity(entry) === key);
      if (index >= 0) next = index;
    }
  }
  return normalize(records);
}

export function windowConversations({ api, scope, snapshot, resume }) {
  let key;
  let ready = false;
  let loading;
  let pending = Promise.resolve();
  let scheduled;
  let durable = [];
  let previous = [];
  const unavailable = new Set();
  const forgottenWhileLoading = new Set();

  function save(force = false, forgotten) {
    if (!ready || key !== scope()) return pending;
    const current = normalize(snapshot());
    for (const record of current) unavailable.delete(identity(record));
    const records = withUnavailable(current, unavailable, previous);
    const serialized = JSON.stringify(records);
    if (!forgotten && (scheduled === serialized || (!force && scheduled === undefined &&
        JSON.stringify(durable) === serialized))) return pending;
    previous = records;
    scheduled = serialized;
    const work = pending.catch(() => {}).then(async () => {
      if (key !== scope()) return;
      await api("conversations/save", { scope: key, records, forgotten });
      durable = records;
    });
    const tracked = work.finally(() => {
      if (pending === tracked) scheduled = undefined;
    });
    pending = tracked;
    return tracked;
  }

  return {
    save() { save().catch(console.warn); },
    checkpoint() { return save(true); },
    track() {
      if (key !== undefined) return;
      key = scope();
      ready = true;
      this.save();
    },
    forget(member) {
      const id = identity(member);
      if (loading && !ready) {
        forgottenWhileLoading.add(id);
        return loading.then(() => save(false, member));
      }
      unavailable.delete(id);
      return save(false, member);
    },
    load(fallback = []) {
      if (loading || key !== undefined) return loading ?? Promise.resolve();
      const loadingScope = scope();
      loading = (async () => {
        const legacyRecords = read(prefix + loadingScope);
        const layoutRecords = normalize(fallback).slice(0, limit);
        const stored = await api("conversations/load", { scope: loadingScope, legacyRecords, layoutRecords });
        if (scope() !== loadingScope) return;
        const candidates = normalize((stored ?? fallback).slice(0, limit))
          .filter((item) => !forgottenWhileLoading.has(identity(item)));
        key = loadingScope;
        previous = candidates;
        try { await resume(candidates); }
        finally {
          if (scope() === loadingScope) {
            for (const item of candidates) {
              const id = identity(item);
              if (!forgottenWhileLoading.has(id)) unavailable.add(id);
            }
            ready = true;
            await save(true);
          }
        }
      })().finally(() => {
        forgottenWhileLoading.clear();
        loading = undefined;
      });
      return loading;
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
