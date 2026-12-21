/**
 * What the model may answer with: one short command per line, read as the line completes so the first one is carried out
 * while the rest is still arriving.
 */
export type Command =
  | { verb: 'title'; text: string }
  | { verb: 'say' | 'ask'; text: string }
  | { verb: 'click' | 'double' | 'right'; at: Target }
  | { verb: 'type'; at: number | null; text: string; replace: boolean }
  | { verb: 'key'; key: string; times: number }
  | { verb: 'scroll'; at: number | null; direction: 'up' | 'down' | 'left' | 'right'; pages: number }
  | { verb: 'drag'; from: Point; to: Point }
  | { verb: 'open'; name: string }
  | { verb: 'point' | 'box'; at: Target; text: string }
  | { verb: 'label'; at: Point; text: string }
  | { verb: 'draw'; points: Point[] }
  | { verb: 'list'; title: string; items: string[] }
  | { verb: 'tick'; item: number }
  | { verb: 'ink'; color: string | null; large: boolean }
  | { verb: 'wait' | 'look' | 'clear' | 'done' | 'ignore' | 'bye' };

/** A place in the picture of the window, 0..1000 on each side. */
export type Point = { x: number; y: number };
/** A control by number, a place, or something only the picture shows, by what it looks like. */
export type Target = { control: number } | Point | { seen: string };

const point = (x: string | undefined, y: string | undefined): Point | null => {
  const px = Number(x);
  const py = Number(y);
  return x && y && px >= 0 && px <= 1000 && py >= 0 && py <= 1000 ? { x: px, y: py } : null;
};

const target = (words: string[]): { at: Target; rest: string } | null => {
  const at = /^@?(\d+(?:\.\d+)?)[,x ]+(\d+(?:\.\d+)?)$/u;
  const first = words[0] ?? '';
  if (first.startsWith('@')) {
    const joined = first.includes(',') ? { pair: at.exec(first), used: 1 } : { pair: at.exec(`${first} ${words[1] ?? ''}`), used: 2 };
    const place = joined.pair ? point(joined.pair[1], joined.pair[2]) : null;
    if (place) return { at: place, rest: words.slice(joined.used).join(' ') };
    const [seen, ...note] = words.join(' ').slice(1).split('|');
    const named = unquote(seen ?? '').slice(0, 120);
    return /\p{L}/u.test(named) ? { at: { seen: named }, rest: note.join('|').trim() } : null;
  }
  const control = Number(first);
  return Number.isInteger(control) && control > 0 ? { at: { control }, rest: words.slice(1).join(' ') } : null;
};

const unquote = (text: string) => {
  const trimmed = text.trim();
  return /^"[\s\S]*"$/u.test(trimmed) && trimmed.length > 1 ? trimmed.slice(1, -1) : trimmed;
};
const literal = (text: string) => unquote(text).replace(/\\n/gu, '\n').replace(/\\t/gu, '\t');

export function parseCommand(line: string): Command | null {
  const text = line.trim().replace(/^[-*]\s+/u, '');
  if (!text || text.startsWith('```')) return null;
  const space = text.search(/\s/u);
  const verb = (space < 0 ? text : text.slice(0, space)).toLowerCase().replace(/:$/u, '');
  const rest = space < 0 ? '' : text.slice(space + 1).trim();
  const words = rest.split(/\s+/u);
  switch (verb) {
    case 'title':
      return rest ? { verb, text: unquote(rest).slice(0, 48) } : null;
    case 'say':
    case 'ask':
      return rest ? { verb, text: literal(rest).slice(0, 600) } : null;
    case 'click':
    case 'double':
    case 'right': {
      const found = target(words);
      return found ? { verb, at: found.at } : null;
    }
    case 'type':
    case 'add': {
      const at = /^\d+$/u.test(words[0] ?? '') && words.length > 1 ? Number(words[0]) : null;
      const value = literal(at === null ? rest : rest.slice(words[0]!.length));
      return value ? { verb: 'type', at, text: value.slice(0, 4000), replace: verb === 'type' && at !== null } : null;
    }
    case 'key': {
      const times = /^x?(\d+)$/u.exec(words[1] ?? '');
      return words[0] ? { verb, key: words[0], times: Math.min(20, Math.max(1, Number(times?.[1] ?? 1))) } : null;
    }
    case 'scroll': {
      const at = /^\d+$/u.test(words[0] ?? '') ? Number(words[0]) : null;
      const [way, pages] = at === null ? words : words.slice(1);
      const direction = (way ?? 'down').toLowerCase();
      if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') return null;
      return { verb, at, direction, pages: Math.min(10, Math.max(1, Number(pages) || 1)) };
    }
    case 'drag': {
      const numbers = rest.match(/\d+(?:\.\d+)?/gu) ?? [];
      const from = point(numbers[0], numbers[1]);
      const to = point(numbers[2], numbers[3]);
      return from && to ? { verb, from, to } : null;
    }
    case 'open':
      return rest ? { verb, name: unquote(rest) } : null;
    case 'point':
    case 'box': {
      const found = target(words);
      return found ? { verb, at: found.at, text: unquote(found.rest).slice(0, 200) } : null;
    }
    case 'label': {
      const found = target(words);
      return found && 'x' in found.at && found.rest ? { verb, at: found.at, text: unquote(found.rest).slice(0, 120) } : null;
    }
    case 'draw': {
      const points = [...rest.matchAll(/(\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)/gu)].map((pair) => point(pair[1], pair[2])).filter((at) => at !== null);
      return points.length > 1 ? { verb, points: points.slice(0, 80) } : null;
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
    case 'wait':
    case 'look':
    case 'clear':
    case 'done':
    case 'ignore':
    case 'bye':
      return { verb };
    default:
      return null;
  }
}

/** Cuts a stream of text into lines as they complete, giving `say` and `ask` as they grow. */
export async function* readCommands(stream: AsyncIterable<string>): AsyncGenerator<{ line: string; command: Command; partial: boolean }> {
  let buffer = '';
  let shown = '';
  for await (const piece of stream) {
    buffer += piece;
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf('\n');
      shown = '';
      const command = parseCommand(line);
      if (command) yield { line: line.trim(), command, partial: false };
    }
    if (/^\s*(?:say|ask)\s+\S+\s/iu.test(buffer) && buffer.length - shown.length > 6) {
      shown = buffer;
      const command = parseCommand(buffer);
      if (command) yield { line: buffer.trim(), command, partial: true };
    }
  }
  const command = parseCommand(buffer);
  if (command) yield { line: buffer.trim(), command, partial: false };
}