export function assistantReplies() {
  const parts = new Map();
  let size = 0;
  return {
    update(id, text, append = false) {
      if (typeof text !== "string") return;
      const previous = parts.get(id) || "";
      if (!append && !text && previous) return;
      // Keep the opening RELAIS directive as well as a full 64 kB report.
      const next = (append ? previous + text : text).slice(-96_000);
      parts.set(id, next);
      size += next.length - previous.length;
      while (size > 128_000 || parts.size > 20) {
        const oldest = parts.keys().next().value;
        size -= parts.get(oldest).length;
        parts.delete(oldest);
      }
    },
    values: () => [...parts.values()],
    clear() { parts.clear(); size = 0; },
  };
}
