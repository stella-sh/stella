import { isCompactCanvasCommands } from "./canvas";
import type { ViewCallMethod, ViewChild } from "./protocol";

export const INLINE_VIEW_METHODS: ReadonlySet<ViewCallMethod> = new Set<ViewCallMethod>([
  "storage.set", "storage.remove", "storage.clear",
  "haptic", "sound.play",
  "send", "openUrl",
]);

export const inlineViewRefusal = (method: ViewCallMethod): string =>
  `${method} isn't available in a view inside a reply: those only draw and answer presses (a View made with the view tool can use it)`;

/**
 * What reaches the owner's Stella, computer or files. An App other people have used together never gets these, on any
 * of the owner's devices: its saved values can hold what a guest typed, and nothing a guest typed may set them off or be handed what is the owner's alone.
 */
export const OWNER_ONLY_METHODS: ReadonlySet<ViewCallMethod> = new Set<ViewCallMethod>([
  "ask", "send", "helper.url", "keepFile", "removeFile", "pickFolder", "folders", "folder", "transcribe",
  "record", "record.control", "location", "clipboard.readText",
]);

export const guestsRefusal = (method: ViewCallMethod): string =>
  `${method} isn't available in an App that other people use or used through a link: nothing they typed may reach the owner's Stella, computer or files`;

export type ViewGestureRule = { needs: "press" | "pressed"; perMinute: number; withinMs?: number };

export const GESTURE_MS = 10_000;

export const VIEW_GESTURE_RULES: Partial<Record<ViewCallMethod, ViewGestureRule>> = {
  send: { needs: "press", perMinute: 6 },
  openUrl: { needs: "press", perMinute: 6 },
  share: { needs: "press", perMinute: 6 },
  "clipboard.writeText": { needs: "press", perMinute: 30, withinMs: 60_000 },
  notify: { needs: "pressed", perMinute: 6 },
  "clipboard.readText": { needs: "press", perMinute: 12 },
  location: { needs: "press", perMinute: 6 },
  pickFolder: { needs: "press", perMinute: 12 },
  record: { needs: "press", perMinute: 12 },
};

export const gestureRefusal = (method: ViewCallMethod, rule: ViewGestureRule): string =>
  rule.needs === "pressed"
    ? `${method} works only once the user has pressed something in the view`
    : `${method} works only right after the user presses something in the view (call it from onPress)`;

/**
 * A source an inline view may show: only what it carries itself, a data: URI as the exact string, with no leading space and no
 * control characters (so no loader can trim, split or reread it as something else). Renderers check each value again right
 * before they hand it to a loader.
 */
// eslint-disable-next-line no-control-regex
export const isContainedSource = (src: unknown): src is string => typeof src === "string" && /^data:[^\u0000-\u001f\u007f]*$/iu.test(src);
const contained = isContainedSource;

const CONTAIN_DEPTH = 256;

const MEDIA_NODES: ReadonlySet<string> = new Set(["Image", "Video", "Audio"]);

export const markdownContained = (text: string): string =>
  text.replace(/!\[/gu, "!\\[").replace(/<(?=\s*\/?\s*(?:img|video|audio|source|iframe|picture|object|embed|link)\b)/giu, "&lt;");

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

export function containTree<T extends ViewChild | null>(tree: T): T {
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
