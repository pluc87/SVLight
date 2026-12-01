import { memberKey } from "./thread-exchange.js";

export function threadParticipants(scope) {
  const local = new Map();
  const owned = new Set();
  const lockName = (member, storage = scope()) => "vslight.thread-owner:" + storage + memberKey(member);
  function update(members) {
    if (!navigator.locks) return;
    const names = new Set(members.map((member) => lockName(member)));
    for (const [name, release] of local) {
      if (names.has(name)) continue;
      local.delete(name);
      release();
    }
    for (const name of names) {
      if (local.has(name)) continue;
      let release;
      const hold = new Promise((resolve) => { release = resolve; });
      local.set(name, release);
      navigator.locks.request(name, async () => {
        if (local.get(name) !== release) return;
        owned.add(name);
        await hold;
        owned.delete(name);
      }).catch(() => {
        if (local.get(name) === release) local.delete(name);
      });
    }
  }
  return {
    update,
    elsewhere(member, held, storage) {
      const name = lockName(member, storage);
      return held.has(name) && !owned.has(name);
    },
  };
}
