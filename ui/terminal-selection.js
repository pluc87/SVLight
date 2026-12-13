export function terminalSelection(terminal) {
  let anchor;
  let head;
  let width;

  return (key) => {
    const { cols, rows, buffer: { active: buffer } } = terminal;
    const selected = terminal.getSelectionPosition();
    if (!selected && buffer.viewportY === buffer.baseY) return false;
    const backward = key === "arrowleft" || key === "arrowup";
    const maximum = buffer.length * cols;
    const start = selected && selected.start.y * cols + selected.start.x;
    const end = selected && selected.end.y * cols + selected.end.x;
    if (width !== cols || start !== Math.min(anchor, head) || end !== Math.max(anchor, head)) {
      anchor = selected ? (backward ? end : start) : Math.min(maximum, (buffer.viewportY + rows) * cols);
      head = selected ? (backward ? start : end) : anchor;
      width = cols;
    }

    if (key === "arrowup" || key === "arrowdown") {
      head = Math.max(0, Math.min(maximum, head + (backward ? -cols : cols)));
    } else {
      const cell = buffer.getNullCell();
      const isWord = (index) => {
        const row = buffer.getLine(Math.floor(index / cols));
        const column = index % cols;
        const value = row?.getCell(column, cell);
        const character = value?.getWidth() === 0 && column > 0
          ? row.getCell(column - 1, cell)?.getChars() : value?.getChars();
        return /\S/u.test(character || "");
      };
      const step = backward ? -1 : 1;
      const index = () => head - (backward ? 1 : 0);
      const within = () => index() >= 0 && index() < maximum;
      while (within() && !isWord(index())) head += step;
      while (within() && isWord(index())) {
        head += step;
        if (head % cols === 0 && !buffer.getLine(head / cols)?.isWrapped) break;
      }
    }

    const first = Math.min(anchor, head);
    if (anchor === head) terminal.clearSelection();
    else terminal.select(first % cols, Math.floor(first / cols), Math.abs(head - anchor));
    const row = Math.min(buffer.length - 1, Math.floor(head / cols));
    if (row < buffer.viewportY) terminal.scrollToLine(row);
    else if (row >= buffer.viewportY + rows) terminal.scrollToLine(row - rows + 1);
    return true;
  };
}
