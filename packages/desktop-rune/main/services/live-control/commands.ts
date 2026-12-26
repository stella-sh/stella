/**
 * What the model may answer with: one short command per line, read as the line completes so the first one is carried out
 * while the rest is still arriving.
 */
export type Command =
  | { verb: 'title'; text: string }
  /** The scope of a reply to a question, before acting on it. */
  | { verb: 'scope'; presses: number; goal: string }
  | { verb: 'say' | 'ask'; text: string; resume?: boolean }
  | { verb: 'click' | 'double' | 'right'; at: Target }
  | { verb: 'type'; at: number | null; text: string; replace: boolean }
  | { verb: 'key'; key: string; times: number }
  | { verb: 'scroll'; at: Target | null; direction: 'up' | 'down' | 'left' | 'right'; pages: number }
  | { verb: 'drag'; points: Point[] }
  | { verb: 'open' | 'quit'; name: string }
  /** A command or small script for this computer itself. */
  | { verb: 'run'; script: string }
  /** A picture she writes herself, for the app in front. */
  | { verb: 'picture'; svg: string }
  /** An item in the menu bar of the app in front, by name. */
  | { verb: 'menu'; path: string[] }
  /** A line that is none of these. */
  | { verb: 'unclear' }
  | { verb: 'point' | 'box'; at: Target; text: string }
  | { verb: 'label'; at: Point; text: string }
  | { verb: 'draw'; points: Point[] }
  | { verb: 'list'; title: string; items: string[] }
  | { verb: 'tick'; item: number }
  | { verb: 'ink'; color: string | null; large: boolean }
  | { verb: 'wait'; seconds: number; until: string }
  | { verb: 'look' | 'clear' | 'done' | 'ignore' | 'bye' };

/** A place in the picture, 0..1000 on each side. */
export type Point = { x: number; y: number };
/** A control by number, or a place in the picture and what is there. */
export type Target = { control: number } | (Point & { seen: string });

const point = (x: string | undefined, y: string | undefined): Point | null => {
  const px = Number(x);
  const py = Number(y);
  return x && y && px >= 0 && px <= 1000 && py >= 0 && py <= 1000 ? { x: px, y: py } : null;
};

/** Every place in a line: "x,y x,y …", or four bare numbers. */
/** One place off the scale means all of them were given on another one: a line without it would go somewhere else. */
const pairs = (text: string): Point[] => {
  const found = [...text.matchAll(/(\d+(?:\.\d+)?)[, ]\s*(\d+(?:\.\d+)?)/gu)].map((pair) => point(pair[1], pair[2]));
  return found.includes(null) ? [] : found.filter((at) => at !== null).slice(0, 80);
};

const target = (words: string[]): { at: Target; rest: string } | null => {
  const place = /^@?\s*(\d+(?:\.\d+)?)[,x ]+\s*(\d+(?:\.\d+)?)(?:\s+(.*))?$/su.exec(words.join(' '));
  if (place && (words[0]!.startsWith('@') || words[0]!.includes(','))) {
    const at = point(place[1], place[2]);
    if (!at) return null;
    const [seen, ...note] = (place[3] ?? '').split('|');
    return { at: { ...at, seen: unquote(seen ?? '').slice(0, 120) }, rest: note.join('|').trim() };
  }
  const control = Number(words[0]);
  return Number.isInteger(control) && control > 0 ? { at: { control }, rest: words.slice(1).join(' ') } : null;
};

const unquote = (text: string) => {
  const trimmed = text.trim();
  return /^"[\s\S]*"$/u.test(trimmed) && trimmed.length > 1 ? trimmed.slice(1, -1) : trimmed;
};
const escapes = (text: string) => text.replace(/\\n/gu, '\n').replace(/\\t/gu, '\t');

const literal = (text: string) => escapes(unquote(text));

/** What only wraps such a call. */
const WRAPS = /^\s*<\/?(?:tool_use|function_calls|tool_call|invoke)\b[^>]*>\s*$/iu;
/** The same command written as tags, which the model falls into now and then: one tool call on one line. */
const untagged = (line: string): string => {
  const call = /<invoke name="(\w+)"\s*>([\s\S]*?)<\/invoke>/iu.exec(line);
  if (!call) return line;
  const given = [...call[2]!.matchAll(/<parameter name="(\w+)"\s*>([\s\S]*?)<\/parameter>/giu)].map((one) => ({ name: one[1]!.toLowerCase(), value: one[2]!.trim() }));
  if (!given.length) return `${call[1]} ${call[2]!.replace(/<[^>]*>/gu, ' ').trim()}`;
  const numbers = given.filter(({ name, value }) => /^(?:x|y)\d?$/u.test(name) && /^\d+(?:\.\d+)?$/u.test(value)).map(({ value }) => value);
  const places = numbers.length % 2 ? [] : numbers.flatMap((x, i) => (i % 2 ? [] : [`@${x},${numbers[i + 1]}`]));
  const rest = given.filter(({ name }) => !places.length || !/^(?:x|y)\d?$/u.test(name)).map(({ value }) => value);
  return [call[1], ...places, rest.join(call[1]!.toLowerCase() === 'menu' ? ' > ' : ' ')].join(' ').trim();
};

export function parseCommand(line: string): Command | null {
  const text = untagged(line).trim().replace(/^[-*]\s+/u, '');
  if (!text || text.startsWith('```')) return null;
  // The picture itself, without the word for it.
  if (/^<svg\b/iu.test(text)) return parseCommand(`picture ${text}`);
  const space = text.search(/\s/u);
  const verb = (space < 0 ? text : text.slice(0, space)).toLowerCase().replace(/:$/u, '');
  const rest = space < 0 ? '' : text.slice(space + 1).trim();
  const words = rest.split(/\s+/u);
  switch (verb) {
    case 'scope': {
      const match = /^(\d+|work|\*)\s+(.+)$/iu.exec(rest);
      return match ? { verb, presses: /^\d+$/u.test(match[1]!) ? Number(match[1]) : Infinity, goal: match[2]!.slice(0, 240) } : null;
    }
    case 'title':
      return rest ? { verb, text: unquote(rest).slice(0, 48) } : null;
    case 'resume':
      return rest ? { verb: 'say', text: literal(rest).slice(0, 600), resume: true } : null;
    case 'say':
    case 'ask':
      return rest ? { verb, text: literal(rest).slice(0, 600) } : null;
    case 'click':
    case 'double':
    case 'right': {
      const found = target(words);
      return found ? { verb, at: found.at } : null;
    }
    case 'add': {
      // At the cursor a number is text, not a control. Even a leading or trailing space belongs to it.
      const raw = /^\s*add[ \t]([^\r\n]+)\r?$/iu.exec(line)?.[1] ?? rest;
      const value = /^".*"$/u.test(raw.trim()) ? literal(raw) : escapes(raw);
      return value ? { verb: 'type', at: null, text: value.slice(0, 4000), replace: false } : null;
    }
    case 'type': {
      const at = /^\d+$/u.test(words[0] ?? '') && words.length > 1 ? Number(words[0]) : null;
      const value = literal(at === null ? rest : rest.slice(words[0]!.length));
      return value ? { verb: 'type', at, text: value.slice(0, 4000), replace: at !== null } : null;
    }
    case 'key': {
      const times = /^x?(\d+)$/u.exec(words[1] ?? '');
      return words[0] ? { verb, key: words[0], times: Math.min(20, Math.max(1, Number(times?.[1] ?? 1))) } : null;
    }
    case 'scroll': {
      // A control or a place, the way and how far, in whatever order they come.
      const place = /@\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/u.exec(rest);
      const where = place && point(place[1], place[2]);
      if (place && !where) return null;
      const said = place ? rest.replace(place[0], ' ').trim() : rest;
      const way = /\b(up|down|left|right)\b/iu.exec(said);
      if (!way && said && !/^\d+$/u.test(said)) return null;
      const number = place ? null : /^\d+\b/u.exec(said);
      const pages = way ? /\d+(?:\.\d+)?/u.exec(said.slice(way.index + way[0].length)) : null;
      const at = where ? { ...where, seen: '' } : number && Number(number[0]) > 0 ? { control: Number(number[0]) } : null;
      return { verb, at, direction: (way?.[1]?.toLowerCase() ?? 'down') as 'up' | 'down' | 'left' | 'right', pages: Math.min(10, Math.max(1, Math.round(Number(pages?.[0])) || 1)) };
    }
    case 'drag': {
      const points = pairs(rest);
      return points.length > 1 ? { verb, points } : null;
    }
    case 'picture': {
      const svg = /<svg[\s\S]*<\/svg>/iu.exec(rest)?.[0];
      return svg ? { verb, svg } : null;
    }
    case 'run':
      return rest ? { verb, script: rest.replace(/^`+|`+$/gu, '').slice(0, 4000) } : null;
    case 'menu': {
      const names = rest.split(/\s*(?:>|→|▸)\s*/u).map(unquote).filter(Boolean);
      return names.length ? { verb, path: names.slice(0, 4) } : null;
    }
    case 'open':
    case 'quit':
      return rest ? { verb, name: unquote(rest) } : null;
    case 'point':
    case 'box': {
      const found = target(words);
      return found ? { verb, at: found.at, text: unquote(found.rest || ('x' in found.at ? found.at.seen : '')).slice(0, 200) } : null;
    }
    case 'label': {
      const found = target(words);
      return found && 'x' in found.at && found.at.seen ? { verb, at: found.at, text: found.at.seen } : null;
    }
    case 'overlay':
    case 'draw': {
      const points = pairs(rest);
      return points.length > 1 ? { verb: 'draw', points } : null;
    }
    case 'list': {
      const [title, ...items] = rest.split('|').map((part) => unquote(part));
      return items.length ? { verb, title: (title ?? '').slice(0, 60), items: items.filter(Boolean).slice(0, 9).map((item) => item.slice(0, 90)) } : null;
    }
    case 'tick':
      return Number(rest) > 0 ? { verb, item: Number(rest) } : null;
    case 'ink': {
      const color = /#[0-9a-f]{6}\b/iu.exec(rest)?.[0] ?? null;
      return { verb, color, large: /\blarge\b/iu.test(rest) };
    }
    case 'wait': {
      const seconds = /^(\d+(?:\.\d+)?)s?$/u.exec(words[0] ?? '');
      return { verb, seconds: seconds ? Math.min(60, Number(seconds[1])) : 0, until: (seconds ? words.slice(1) : words).join(' ').slice(0, 160) };
    }
    case 'clear':
    case 'done':
    case 'ignore':
    case 'bye':
      return { verb };
    default:
      return null;
  }
}

const remembered = (line: string, command: Command) => {
  if (command.verb === 'type' && !command.replace && command.text !== command.text.trim() && /^\s*add\b/iu.test(line)) {
    return `add "${command.text.replace(/\n/gu, '\\n').replace(/\t/gu, '\\t')}"`;
  }
  return untagged(line).trim();
};

/** Cuts a stream of text into lines as they complete, giving `say` and `ask` as they grow. */
export async function* readCommands(stream: AsyncIterable<string>): AsyncGenerator<{ line: string; command: Command; partial: boolean }> {
  let buffer = '';
  let shown = '';
  for await (const piece of stream) {
    buffer += piece;
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      // A picture may be written over many lines: it is one command, up to its own end.
      if (/^\s*(?:picture\b|<svg\b)/iu.test(buffer)) {
        const over = buffer.search(/<\/svg>/iu);
        if (over < 0) break;
        buffer = buffer.slice(0, over).replace(/\s*\n\s*/gu, ' ') + buffer.slice(over);
        end = buffer.indexOf('\n');
        if (end < 0) break;
      }
      if (/^\s*<invoke\b/iu.test(buffer)) {
        const over = buffer.search(/<\/invoke>/iu);
        if (over < 0) break;
        buffer = buffer.slice(0, over).replace(/\s*\n\s*/gu, ' ') + buffer.slice(over);
        end = buffer.indexOf('\n');
        if (end < 0) break;
      }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf('\n');
      shown = '';
      const command = parseCommand(line) ?? (/\w/u.test(line) && !WRAPS.test(line) ? ({ verb: 'unclear' } as const) : null);
      if (command) yield { line: remembered(line, command), command, partial: false };
    }
    if (/^\s*(?:say|ask|resume)\s+\S+\s/iu.test(buffer) && buffer.length - shown.length > 6) {
      shown = buffer;
      const command = parseCommand(buffer);
      if (command) yield { line: buffer.trim(), command, partial: true };
    }
  }
  const command = parseCommand(buffer) ?? (/\w/u.test(buffer) && !WRAPS.test(buffer) ? ({ verb: 'unclear' } as const) : null);
  if (command) yield { line: remembered(buffer, command), command, partial: false };
}