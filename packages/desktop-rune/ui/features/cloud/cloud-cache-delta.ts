export function cloudCacheDelta<T extends { seq: number }>(
  previous: readonly T[],
  records: readonly T[],
): {
  records: readonly T[];
  retainedRange?: { fromSeq: number; toSeq: number };
} {
  const prevLen = previous.length;
  const recLen = records.length;
  if (prevLen === 0 || recLen === 0) return { records };

  // Fast path: previous is a contiguous monotonic sequence (the canonical cache window).
  const baseSeq = previous[0]!.seq;
  const contiguous = previous[prevLen - 1]!.seq - baseSeq + 1 === prevLen;
  let priorBySeq: Map<number, T> | null = null;
  if (!contiguous) {
    priorBySeq = new Map();
    for (let i = 0; i < prevLen; i += 1) {
      const r = previous[i]!;
      priorBySeq.set(r.seq, r);
    }
  }

  let start = 0;
  let bestStart = 0;
  let bestLength = 0;
  for (let index = 0; index <= recLen; index += 1) {
    const record = records[index];
    let matches = false;
    if (record) {
      if (priorBySeq !== null) {
        matches = priorBySeq.get(record.seq) === record;
      } else {
        const offset = record.seq - baseSeq;
        matches =
          offset >= 0 &&
          offset < prevLen &&
          previous[offset] === record;
      }
    }
    if (!matches) {
      const length = index - start;
      if (length > bestLength) {
        bestStart = start;
        bestLength = length;
      }
      start = index + 1;
    }
  }
  if (bestLength === 0) return { records };
  const retainedRange = {
    fromSeq: records[bestStart]!.seq,
    toSeq: records[bestStart + bestLength - 1]!.seq,
  };
  if (bestStart === 0) {
    return {
      records: bestLength === recLen ? [] : records.slice(bestLength),
      retainedRange,
    };
  }
  if (bestStart + bestLength === recLen) {
    return {
      records: records.slice(0, bestStart),
      retainedRange,
    };
  }
  return {
    records: [
      ...records.slice(0, bestStart),
      ...records.slice(bestStart + bestLength),
    ],
    retainedRange,
  };
}
