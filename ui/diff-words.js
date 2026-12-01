function tokens(line) {
  return line.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) || [];
}

function pair(left, right) {
  if (left.length + right.length > 12_000) return;
  const a = tokens(left.slice(1)), b = tokens(right.slice(1));
  if (!a.length || !b.length || a.length * b.length > 6400) return;
  const width = b.length + 1;
  const scores = new Uint16Array((a.length + 1) * width);
  for (let x = a.length - 1; x >= 0; x--) {
    for (let y = b.length - 1; y >= 0; y--) {
      const i = x * width + y;
      scores[i] = a[x] === b[y] ? 1 + scores[i + width + 1] : Math.max(scores[i + width], scores[i + 1]);
    }
  }
  const matchedA = new Set(), matchedB = new Set();
  for (let x = 0, y = 0; x < a.length && y < b.length;) {
    if (a[x] === b[y]) { matchedA.add(x++); matchedB.add(y++); }
    else if (scores[(x + 1) * width + y] >= scores[x * width + y + 1]) x++;
    else y++;
  }
  return [[a, matchedA], [b, matchedB]];
}

export function wordChanges(lines) {
  const changes = new Map();
  let inHunk = false;
  let removed = [], added = [];
  let budget = 150;
  function flush() {
    for (let i = 0; i < Math.min(removed.length, added.length) && budget > 0; i++, budget--) {
      const old = removed[i], next = added[i];
      const words = pair(lines[old], lines[next]);
      if (words) { changes.set(old, words[0]); changes.set(next, words[1]); }
    }
    removed = [];
    added = [];
  }
  for (const [index, line] of lines.entries()) {
    if (line.startsWith("diff --git ")) inHunk = false;
    if (inHunk && line[0] === "-") {
      if (added.length) flush();
      removed.push(index);
    } else if (inHunk && line[0] === "+") added.push(index);
    else {
      flush();
      if (line.startsWith("@@ ")) inHunk = true;
    }
    if (!budget) break;
  }
  flush();
  return changes;
}

export function highlightWords(node, prefix, [words, matched]) {
  node.append(prefix);
  words.forEach((word, index) => {
    if (matched.has(index)) node.append(word);
    else {
      const tag = document.createElement("mark");
      tag.textContent = word;
      node.append(tag);
    }
  });
}
