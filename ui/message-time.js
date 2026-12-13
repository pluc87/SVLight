const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function messageTime(node, timestamp) {
  if (timestamp == null) return;
  const date = new Date(typeof timestamp === "number" && timestamp < 100_000_000_000 ? timestamp * 1000 : timestamp);
  if (Number.isFinite(date.getTime())) node.dataset.messageTime = clock.format(date);
}
