// What a view may reach through its host, and when, the same on every platform (ViewSession applies it
// before any host capability runs, so no host can forget it).
//
// Two kinds of view run on the same hosts:
// - A View the `view` tool made (a dashboard, an app): it may fetch and ask Stella's model, but a call
//   that reads what the user has (the clipboard, where they are) or reaches outside the view (a link,
//   the share sheet, a notification, the clipboard) needs the user's own press in the view.
// - An inline view, a ```view block in a reply (`@stella/contracts/inline-views`): it runs as soon as
//   the reply draws, with no tool call and nothing the user agreed to, and the model may have written
//   it from text someone planted in a page, mail or file it read. It only draws and answers presses:
//   its own saved values, haptics and sounds, and, from a press, a chat message or a link. No network,
//   no model, no Drive, no clipboard, no location, no notifications, no files, and it shows no image
//   or media that would load from elsewhere (a URL could carry what the user typed into it).
import { isCompactCanvasCommands } from "./canvas";
import type { ViewCallMethod, ViewChild } from "./protocol";

/** Every call an inline view may make. */
export const INLINE_VIEW_METHODS: ReadonlySet<ViewCallMethod> = new Set<ViewCallMethod>([
  "storage.set", "storage.remove", "storage.clear",
  "haptic", "sound.play",
  "send", "openUrl",
]);

/** What an inline view sees when it calls anything else. */
export const inlineViewRefusal = (method: ViewCallMethod): string =>
  `${method} isn't available in a view inside a reply: those only draw and answer presses (a View made with the view tool can use it)`;

/**
 * Calls that need the user's own gesture (a press, submit or key in the view):
 * - `press`: within `withinMs` of one, and once per gesture for each method, so one press opens one
 *   link or reads the clipboard once.
 * - `pressed`: any time after the user first pressed in the view (a timer's notification when it ends).
 * Each is rate-limited per view as well.
 */
export type ViewGestureRule = { needs: "press" | "pressed"; perMinute: number; withinMs?: number };

/** How long after a gesture a `press` call may still use it. */
export const GESTURE_MS = 10_000;

export const VIEW_GESTURE_RULES: Partial<Record<ViewCallMethod, ViewGestureRule>> = {
  // Acts as the user in the chat.
  send: { needs: "press", perMinute: 6 },
  // Reach outside the view.
  openUrl: { needs: "press", perMinute: 6 },
  share: { needs: "press", perMinute: 6 },
  // A copy may wait on an ask the press started.
  "clipboard.writeText": { needs: "press", perMinute: 30, withinMs: 60_000 },
  notify: { needs: "pressed", perMinute: 6 },
  // Read what the user has.
  "clipboard.readText": { needs: "press", perMinute: 12 },
  location: { needs: "press", perMinute: 6 },
  pickFolder: { needs: "press", perMinute: 12 },
  // Turns the microphone on.
  record: { needs: "press", perMinute: 12 },
};

export const gestureRefusal = (method: ViewCallMethod, rule: ViewGestureRule): string =>
  rule.needs === "pressed"
    ? `${method} works only once the user has pressed something in the view`
    : `${method} works only right after the user presses something in the view (call it from onPress)`;

// ---------------------------------------------------------------- media an inline view shows

/**
 * A source an inline view may show: only what it carries itself, a data: URI as the exact string, with no leading space and no
 * control characters (so no loader can trim, split or reread it as something else). Renderers check each value again right
 * before they hand it to a loader.
 */
// eslint-disable-next-line no-control-regex
export const isContainedSource = (src: unknown): src is string => typeof src === "string" && /^data:[^\u0000-\u001f\u007f]*$/iu.test(src);
const contained = isContainedSource;

/** How deep containTree looks; anything deeper is removed, not trusted. */
const CONTAIN_DEPTH = 256;

const MEDIA_NODES: ReadonlySet<string> = new Set(["Image", "Video", "Audio"]);

/** Markdown images and embedded HTML media: shown as text, never loaded. Applied to the text as the renderer joins it. */
export const markdownContained = (text: string): string =>
  text.replace(/!\[/gu, "!\\[").replace(/<(?=\s*\/?\s*(?:img|video|audio|source|iframe|picture|object|embed|link)\b)/giu, "&lt;");

/** Canvas commands without images from elsewhere, in either encoding (`@stella/views/canvas`). Changes them in place. */
export function containCanvasCommands(commands: unknown): unknown {
  if (Array.isArray(commands)) {
    for (const command of commands) {
      if (Array.isArray(command) && command[0] === "image" && !contained(command[1])) command[1] = "";
    }
    return commands;
  }
  if (!isCompactCanvasCommands(commands)) return commands;
  const a = commands.a;
  const pool = Array.isArray(commands.p) ? commands.p : [];
  // Operand counts by opcode (see canvas.ts); 9 (polyline) carries its own count.
  const operands: Record<number, number> = { 1: 4, 2: 4, 3: 5, 4: 5, 5: 5, 6: 5, 7: 5, 8: 2, 10: 4, 11: 5, 12: 0, 13: 0, 14: 2, 15: 1, 16: 2, 17: 1, 18: 1 };
  let i = 0;
  while (i < a.length) {
    const op = a[i]!;
    if (op === 9) {
      i += 3 + (a[i + 2] ?? 0);
      continue;
    }
    if (op === 11) {
      const idx = a[i + 1]!;
      if (!(idx >= 0 && idx < pool.length && contained(pool[idx]))) a[i + 1] = -1;
    }
    const n = operands[op];
    if (n === undefined) break;
    i += 1 + n;
  }
  return commands;
}

/**
 * An inline view's tree as it may be shown: Image, Video and Audio sources (and Image preloads) other than data: URIs
 * are dropped (nothing loads from the network or the Drive), as are Markdown images and canvas
 * images. Changes the tree in place (it is the run's own, fresh from its post) and returns it.
 */
export function containTree<T extends ViewChild | null>(tree: T): T {
  // Returns false for a value too deep to inspect: its holder removes it rather than show it unchecked.
  const visit = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value !== "object") return true;
    if (depth > CONTAIN_DEPTH) return false;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item === "object" && item !== null && !visit(item, depth + 1)) value[i] = null;
      }
      return true;
    }
    const node = value as { t?: unknown; p?: Record<string, unknown>; c?: unknown[] };
    if (typeof node.t !== "string") {
      // Plain data in a prop (rows, cells, items): nodes may sit anywhere inside.
      for (const key in node) {
        const v = (node as Record<string, unknown>)[key];
        if (typeof v === "object" && v !== null && !visit(v, depth + 1)) (node as Record<string, unknown>)[key] = null;
      }
      return true;
    }
    const p = node.p && typeof node.p === "object" ? node.p : null;
    if (p && MEDIA_NODES.has(node.t) && "src" in p && !contained(p.src)) p.src = "";
    if (p && node.t === "Image" && "preload" in p) p.preload = Array.isArray(p.preload) ? p.preload.filter(contained) : [];
    if (node.t === "Markdown" && Array.isArray(node.c)) {
      // The renderer joins a Markdown node's strings into one text: contain that text, so no image
      // syntax can form across two children.
      node.c = [markdownContained(node.c.filter((c): c is string => typeof c === "string").join(""))];
    }
    if (p && node.t === "Canvas" && "commands" in p) containCanvasCommands(p.commands);
    if (Array.isArray(node.c)) visit(node.c, depth + 1);
    if (p) {
      for (const key in p) {
        if (key === "commands") continue;
        const v = p[key];
        if (typeof v === "object" && v !== null && !visit(v, depth + 1)) p[key] = null;
      }
    }
    return true;
  };
  if (!visit(tree, 0)) return null as T;
  return tree;
}
