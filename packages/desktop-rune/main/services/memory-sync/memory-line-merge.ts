type Hunk = { start: number; end: number; lines: readonly string[]; side: 0 | 1 };

type SplitText = { lines: string[]; eol: string; terminated: boolean; empty: boolean };

const MAX_EDITS = 4_000;

/**
 * Lines keep their terminator, and an unterminated last line gets the file's own line ending so it still
 * matches the same line elsewhere. Each line is prefixed with the length of its terminator ("1" or "2"), so
 * when the merged file ends without one, exactly the bytes that line's source ended it with are cut: a last
 * line "b\r" in an LF file is "b\r" plus a synthetic "\n", never a CRLF line "b".
 */
const split = (text: string): SplitText => {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const raw = text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const terminated = text.length === 0 || text.endsWith("\n");
  if (!terminated) raw[raw.length - 1] += eol;
  const lines = raw.map((line) => (eol === "\r\n" && line.endsWith("\r\n") ? "2" : "1") + line);
  return { lines, eol, terminated, empty: text.length === 0 };
};

const textOf = (line: string): string => line.slice(1);

const matchedPairs = (a: Int32Array, b: Int32Array): Array<[number, number]> | null => {
  const n = a.length;
  const m = b.length;
  const trace: Int32Array[] = [];
  let previous = new Int32Array([0, 0]);
  let found = -1;
  for (let d = 0; d <= Math.min(n + m, MAX_EDITS) && found < 0; d += 1) {
    const current = new Int32Array(d + 1);
    const at = (k: number) => previous[(k + d - 1) >> 1]!;
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : k === -d || (k !== d && at(k - 1) < at(k + 1)) ? at(k + 1) : at(k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      current[(k + d) >> 1] = x;
      if (x >= n && y >= m) found = d;
    }
    trace.push(current);
    previous = current;
  }
  if (found < 0) return null;
  const pairs: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d -= 1) {
    const before = trace[d - 1]!;
    const at = (k: number) => before[(k + d - 1) >> 1]!;
    const k = x - y;
    const fromK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const fromX = at(fromK);
    const fromY = fromX - fromK;
    const stepX = fromK === k + 1 ? fromX : fromX + 1;
    const stepY = stepX - k;
    while (x > stepX && y > stepY) {
      x -= 1;
      y -= 1;
      pairs.push([x, y]);
    }
    x = fromX;
    y = fromY;
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    pairs.push([x, y]);
  }
  return pairs.reverse();
};

const changes = (
  base: readonly string[],
  side: readonly string[],
  ids: Map<string, number>,
  tag: 0 | 1,
): Hunk[] | null => {
  let head = 0;
  while (head < base.length && head < side.length && base[head] === side[head]) head += 1;
  let tail = 0;
  while (
    tail < base.length - head &&
    tail < side.length - head &&
    base[base.length - 1 - tail] === side[side.length - 1 - tail]
  ) {
    tail += 1;
  }
  const intern = (lines: readonly string[], from: number, to: number) => {
    const out = new Int32Array(to - from);
    for (let index = from; index < to; index += 1) {
      const line = lines[index]!;
      let id = ids.get(line);
      if (id === undefined) {
        id = ids.size;
        ids.set(line, id);
      }
      out[index - from] = id;
    }
    return out;
  };
  const pairs = matchedPairs(
    intern(base, head, base.length - tail),
    intern(side, head, side.length - tail),
  );
  if (pairs === null) return null;
  const hunks: Hunk[] = [];
  let i = head;
  let j = head;
  for (const [x, y] of [
    ...pairs.map(([x, y]) => [x + head, y + head] as const),
    [base.length - tail, side.length - tail] as const,
  ]) {
    if (x > i || y > j) hunks.push({ start: i, end: x, lines: side.slice(j, y), side: tag });
    i = x + 1;
    j = y + 1;
  }
  return hunks;
};

const overlaps = (x: Hunk, y: Hunk): boolean => {
  const xEmpty = x.start === x.end;
  const yEmpty = y.start === y.end;
  if (xEmpty && yEmpty) return x.start === y.start;
  if (xEmpty) return y.start < x.start && x.start < y.end;
  if (yEmpty) return x.start < y.start && y.start < x.end;
  return x.start < y.end && y.start < x.end;
};

const append = (out: string[], lines: readonly string[], from = 0, to = lines.length): void => {
  for (let index = from; index < to; index += 1) out.push(lines[index]!);
};

const counts = (lines: readonly string[]): Map<string, number> => {
  const found = new Map<string, number>();
  for (const line of lines) if (textOf(line).trim()) found.set(line, (found.get(line) ?? 0) + 1);
  return found;
};

const sameLines = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((line, index) => line === b[index]);

const applied = (base: readonly string[], hunks: readonly Hunk[], from: number, to: number): string[] => {
  const out: string[] = [];
  let at = from;
  for (const hunk of hunks) {
    append(out, base, at, hunk.start);
    append(out, hunk.lines);
    at = hunk.end;
  }
  append(out, base, at, to);
  return out;
};

const unionOfInsertions = (first: readonly string[], second: readonly string[]): string[] => {
  let head = 0;
  while (head < first.length && head < second.length && first[head] === second[head]) head += 1;
  let tail = 0;
  while (
    tail < first.length - head &&
    tail < second.length - head &&
    first[first.length - 1 - tail] === second[second.length - 1 - tail]
  ) {
    tail += 1;
  }
  return [
    ...first.slice(0, first.length - tail),
    ...second.slice(head, second.length - tail),
    ...first.slice(first.length - tail),
  ];
};

const resolveCluster = (base: readonly string[], cluster: readonly Hunk[]): string[] | null => {
  const from = Math.min(...cluster.map((hunk) => hunk.start));
  const to = Math.max(...cluster.map((hunk) => hunk.end));
  const first = applied(base, cluster.filter((hunk) => hunk.side === 0), from, to);
  const second = applied(base, cluster.filter((hunk) => hunk.side === 1), from, to);
  if (sameLines(first, second)) return first;
  if (cluster.length === 2 && cluster.every((hunk) => hunk.start === from && hunk.end === from)) {
    return unionOfInsertions(first, second);
  }
  return null;
};

/**
 * Three-way line merge of two edits of `base`. Returns null when both edits change the same lines differently,
 * or when the result would repeat a line more often than either edit has it.
 * Lines both sides insert at the same point are kept, `first`'s before `second`'s.
 */
export const mergeLines = (base: string, first: string, second: string): string | null => {
  if (first === second || second === base) return first;
  if (first === base) return second;
  const original = split(base);
  const left = split(first);
  const right = split(second);
  const ids = new Map<string, number>();
  const leftHunks = changes(original.lines, left.lines, ids, 0);
  const rightHunks = changes(original.lines, right.lines, ids, 1);
  if (leftHunks === null || rightHunks === null) return null;
  const hunks = [...leftHunks, ...rightHunks].sort(
    (x, y) =>
      x.start - y.start ||
      Number(x.start !== x.end) - Number(y.start !== y.end) ||
      x.side - y.side,
  );
  const out: string[] = [];
  let at = 0;
  let cluster: Hunk[] = [];
  const flush = (): boolean => {
    if (cluster.length === 0) return true;
    const from = Math.min(...cluster.map((hunk) => hunk.start));
    if (from < at) return false;
    const lines = cluster.length === 1 ? cluster[0]!.lines : resolveCluster(original.lines, cluster);
    if (lines === null) return false;
    append(out, original.lines, at, from);
    append(out, lines);
    at = Math.max(...cluster.map((hunk) => hunk.end));
    cluster = [];
    return true;
  };
  for (const hunk of hunks) {
    if (!cluster.some((other) => other.side !== hunk.side && overlaps(other, hunk)) && !flush()) {
      return null;
    }
    cluster.push(hunk);
  }
  if (!flush()) return null;
  append(out, original.lines, at);
  const leftCounts = counts(left.lines);
  const rightCounts = counts(right.lines);
  for (const [line, count] of counts(out)) {
    if (count > Math.max(leftCounts.get(line) ?? 0, rightCounts.get(line) ?? 0)) return null;
  }
  // An empty side has no last line, so it says nothing about how the file ends.
  const leftEnd = left.empty ? original.terminated : left.terminated;
  const rightEnd = right.empty ? original.terminated : right.terminated;
  const terminated = leftEnd === original.terminated ? rightEnd : leftEnd;
  const text = out.map(textOf).join("");
  const last = out[out.length - 1];
  if (terminated || last === undefined) return text;
  return text.slice(0, -Number(last[0]));
};