export function codexRecovery(scope) {
  const key = () => "vslight.codexRecovery:" + scope();
  function read() {
    try {
      const ids = JSON.parse(localStorage.getItem(key()) ?? "[]");
      return Array.isArray(ids) ? ids : [];
    } catch { return []; }
  }
  function write(ids) {
    try { localStorage.setItem(key(), JSON.stringify(ids)); }
    catch { /* Local preferences may be unavailable. */ }
  }
  return {
    blocked: (id) => read().includes(id),
    remember(id) {
      if (id) write([...read().filter((item) => item !== id).slice(-49), id]);
    },
    clear(id) {
      const ids = read();
      if (ids.includes(id)) write(ids.filter((item) => item !== id));
    },
  };
}
