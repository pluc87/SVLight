function key(scope, agent, id) {
  return "vslight.threadPermissions:" + JSON.stringify([scope, agent, id]);
}

export function threadPermission(scope, agent, id, option) {
  if (!id) return;
  try {
    const value = JSON.parse(localStorage.getItem(key(scope, agent, id)));
    if (value?.option === option && typeof value?.mode === "string") return value.mode;
  } catch { /* The agent's default still applies. */ }
}

export function rememberThreadPermission(scope, agent, id, option, mode) {
  if (id) localStorage.setItem(key(scope, agent, id), JSON.stringify({ option, mode }));
}
