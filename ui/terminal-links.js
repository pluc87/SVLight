import { webAddresses } from "./web-links.js";

export function terminalLinks(terminal, row) {
  const buffer = terminal.buffer.active;
  const limit = Math.max(1, Math.ceil(16_384 / terminal.cols));
  let first = row;
  let last = row;
  while (first > 0 && buffer.getLine(first)?.isWrapped && row - first < limit) first--;
  while (buffer.getLine(last + 1)?.isWrapped && last - first < limit) last++;
  if (buffer.getLine(first)?.isWrapped || buffer.getLine(last + 1)?.isWrapped) return [];
  let candidate = "";
  for (let y = first; y <= last; y++) candidate += buffer.getLine(y)?.translateToString(false, 0, terminal.cols) || "";
  if (!/https?:\/\//i.test(candidate)) return [];
  let text = "";
  const ranges = [];
  const cell = buffer.getNullCell();
  for (let y = first; y <= last; y++) {
    const line = buffer.getLine(y);
    if (!line) return [];
    for (let x = 0; x < terminal.cols; x++) {
      const value = line.getCell(x, cell);
      if (!value?.getWidth()) continue;
      const chars = value.getChars() || " ";
      const position = { x: x + 1, y: y + 1 };
      for (let index = 0; index < chars.length; index++) ranges.push(position);
      text += chars;
    }
  }
  return [...webAddresses(text)].flatMap(({ address, index }) => {
    const start = ranges[index];
    const end = ranges[index + address.length - 1];
    return start.y <= row + 1 && end.y >= row + 1 ? [{ address, range: { start, end } }] : [];
  });
}

export function terminalLinkAt(terminal, row, column) {
  return terminalLinks(terminal, row).find(({ range: { start, end } }) =>
    (row + 1 > start.y || column + 1 >= start.x) && (row + 1 < end.y || column + 1 <= end.x));
}
