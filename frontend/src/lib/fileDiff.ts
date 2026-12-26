export interface FileDifference {
  local: { start: number; count: number };
  remote: { start: number; count: number };
}

export function compareLines(localText: string, remoteText: string) {
  const local = localText.split("\n");
  const remote = remoteText.split("\n");
  let head = 0;
  while (head < local.length && head < remote.length && local[head] === remote[head]) head++;
  let left = local.length;
  let right = remote.length;
  while (left > head && right > head && local[left - 1] === remote[right - 1]) {
    left--;
    right--;
  }

  const differences: FileDifference[] = [];
  const add = (i: number, j: number, endI: number, endJ: number) => {
    if (i !== endI || j !== endJ) differences.push({
      local: { start: i + 1, count: endI - i }, remote: { start: j + 1, count: endJ - j },
    });
  };
  const width = right - head + 1;
  const height = left - head + 1;
  if (width === 1 || height === 1 || width * height > 1_000_000) {
    add(head, head, left, right);
    return { differences, limited: width > 1 && height > 1 };
  }
  const numbers = new Map<string, number>();
  const lineIds = (lines: string[], end: number) => lines.slice(head, end).map((line) => {
    const existing = numbers.get(line);
    if (existing !== undefined) return existing;
    const id = numbers.size;
    numbers.set(line, id);
    return id;
  });
  const localIds = lineIds(local, left);
  const remoteIds = lineIds(remote, right);
  const matches = new Uint32Array(width * height);
  for (let i = left - 1; i >= head; i--) {
    const row = (i - head) * width;
    for (let j = right - 1; j >= head; j--) {
      const cell = row + j - head;
      matches[cell] = localIds[i - head] === remoteIds[j - head] ? 1 + matches[cell + width + 1] :
        Math.max(matches[cell + 1], matches[cell + width]);
    }
  }
  let i = head;
  let j = head;
  let startI = i;
  let startJ = j;
  while (i < left && j < right) {
    if (local[i] === remote[j]) {
      add(startI, startJ, i, j);
      startI = ++i;
      startJ = ++j;
    } else {
      const cell = (i - head) * width + j - head;
      if (matches[cell + 1] > matches[cell + width]) j++;
      else i++;
    }
  }
  add(startI, startJ, left, right);
  return { differences, limited: false };
}

export function lineMarks(differences: FileDifference[], side: "local" | "remote") {
  return differences.flatMap(({ local, remote }) => {
    const range = side === "local" ? local : remote;
    if (!range.count) return [];
    const mark = local.count && remote.count ? "changed" : side === "local" ? "added" : "removed";
    return [{ start: range.start, end: range.start + range.count, mark }];
  });
}
