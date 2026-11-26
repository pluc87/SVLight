export function cachedSessions(scope, agent) {
  try {
    const data = JSON.parse(localStorage.getItem(cacheKey(scope, agent)) || "[]");
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function rememberSessions(scope, agent, entries, append) {
  const items = new Map();
  if (append) {
    for (const entry of cachedSessions(scope, agent)) items.set(entry.id, entry);
  }
  for (const entry of entries) {
    if (typeof entry.id !== "string" || !entry.id) continue;
    items.set(entry.id, {
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title.slice(0, 180) : "",
      updatedAt: entry.updatedAt,
    });
  }
  try {
    localStorage.setItem(cacheKey(scope, agent), JSON.stringify([...items.values()].slice(0, 60)));
  } catch {}
}

function cacheKey(scope, agent) {
  return "vslight.sessions:" + agent + ":" + scope;
}
