/**
 * Where a line of writing can be cut so that only the sentences that quote something erased go. Anything whose sentences
 * can't be told apart (code, a table, JSON, writing without sentence marks) is one piece, so the whole line goes.
 */
const MARKER = /^\s*(?:>\s*)*(?:(?:[-*+•·]|\d{1,3}[.)、]|#{1,6})(?:\s+\[[ xX]\])?\s+)?/u;
const CLOSERS = /["'”’»)\]}】」』）》〉*_~`]/u;
/** These end a sentence on their own; the others only before a space or the end of the line. */
const ENDS_ALONE = /[。！？｡؟।॥]/u;
const ENDS = /[.!?…]/u;
const EAST_ASIAN = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/u;
const SHORTENED = /(?:^|[\s("'“‘[])(?:e\.g|i\.e|a\.m|p\.m|etc|vs|cf|al|approx|no|nos|fig|vol|pp?|ch|sec|dept|est|inc|ltd|co|corp|mr|mrs|ms|dr|prof|sr|jr|st|mt|gen|rev|hon|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|bzw|ca|usw|nr|bspw|evtl|inkl|sra?|srta|ud|uds|pág|núm|tp|(?:\p{L}\.)*\p{L})$/iu;
const NOT_WRITING = /^(?: {4,}|\t)|^\s*(?:\||\{|\}|\]|\[\s*(?:[{"\]]|-?\d|$)|<[/!a-z]|\/\/|\/\*|\$ |["'][^"']{1,80}["']\s*:)|[;{}]\s*$|\|.*\|/iu;

/** The pieces of `text`, a line without its marker. Joined, they are `text` again. */
export const sentencesOf = (text: string): string[] => {
  const pieces: string[] = [];
  let from = 0;
  for (let at = 0; at < text.length; at += 1) {
    const alone = ENDS_ALONE.test(text[at]!);
    if (!alone && !ENDS.test(text[at]!)) continue;
    let end = at + 1;
    while (end < text.length && (ENDS.test(text[end]!) || ENDS_ALONE.test(text[end]!))) end += 1;
    while (end < text.length && CLOSERS.test(text[end]!)) end += 1;
    let next = end;
    while (next < text.length && /\s/u.test(text[next]!)) next += 1;
    const follows = text.slice(next, next + 2);
    if (!alone && next < text.length) {
      const inEastAsian = text[at] === "…" && EAST_ASIAN.test(follows);
      if (next === end && !inEastAsian) continue;
      if (/^["'“‘(*_]*\p{Ll}/u.test(follows)) continue;
      if (text[at] === "." && end === at + 1 && (SHORTENED.test(text.slice(from, at)) || /^\s*\d{1,3}$/u.test(text.slice(from, at)))) continue;
    }
    pieces.push(text.slice(from, next));
    from = next;
    at = next - 1;
  }
  if (from < text.length) pieces.push(text.slice(from));
  return pieces;
};

const count = (text: string, mark: string): number => text.split(mark).length - 1;
/** Whether markdown that is opened in it is also closed in it. */
const closed = (text: string): boolean =>
  ["**", "__", "~~", "`"].every((mark) => count(text, mark) % 2 === 0) &&
  count(text.replaceAll("**", ""), "*") % 2 === 0 &&
  count(text, "[") === count(text, "]") &&
  !/\]\([^)]*$/u.test(text);

/**
 * `line` without the sentences for which `goes` is true. Each is asked for by where it starts and ends in what `read`
 * makes of the line. `inCode`: the line is inside a block of code.
 */
export const withoutSentences = (
  line: string,
  notice: string,
  read: (text: string) => string,
  goes: (from: number, to: number) => boolean,
  inCode = false,
): { text: string; gone: string } => {
  const marker = inCode || NOT_WRITING.test(line) ? "" : (MARKER.exec(line)?.[0] ?? "");
  const whole = { text: inCode ? notice : (/\S/u.test(marker) ? marker : "") + notice, gone: line.slice(marker.length) };
  if (inCode || NOT_WRITING.test(line)) return whole;
  // A notice from an earlier erase is a piece of its own, whatever stands beside it.
  const pieces = line.slice(marker.length).split(notice).flatMap((part, index) => [...(index > 0 ? [notice] : []), ...sentencesOf(part)]);
  let at = read(marker).length;
  if (pieces.length < 2 || read(marker) + pieces.map(read).join("") !== read(line)) return whole;
  let text = marker;
  let gone = "";
  let kept = "";
  let noticed = false;
  for (const piece of pieces) {
    const from = at;
    at += read(piece).length;
    const isNotice = piece === notice;
    if (!isNotice && !goes(from, at)) {
      if (noticed && !/^\s/u.test(piece) && !/\s$/u.test(text)) text += " ";
      text += piece;
      if (piece.trim()) noticed = false;
      kept += piece;
      continue;
    }
    if (!closed(kept)) return whole;
    kept = "";
    if (!isNotice) gone += piece;
    if (!noticed) text += (/\S$/u.test(text) && text !== marker ? " " : "") + notice + (isNotice ? "" : (/\s+$/u.exec(piece)?.[0] ?? ""));
    noticed = true;
  }
  if (!closed(kept)) return whole;
  return { text: text.trimEnd(), gone };
};