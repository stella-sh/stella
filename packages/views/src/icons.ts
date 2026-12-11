// Icon names in views: Lucide's kebab-case names (aliases included), plus a few everyday words
// agents reach for. The renderer, the agent tool's lint and every host resolve names here.
import { VIEW_ICONS } from "./icons.gen";
import { LUCIDE_ALIASES } from "./icon-aliases.gen";

export { VIEW_ICONS };

/** Everyday words for icons Lucide names differently. */
export const ICON_ALIASES: Readonly<Record<string, string>> = {"warning": "triangle-alert", "error": "circle-alert", "alert-circle": "circle-alert", "success": "circle-check", "check-circle-2": "circle-check", "more": "ellipsis", "more-horizontal": "ellipsis", "more-vertical": "ellipsis-vertical", "magic": "wand-sparkles", "close": "x", "add": "plus", "remove": "minus", "gear": "settings", "edit": "pencil", "time": "clock", "person": "user", "favorite": "star", "refresh": "refresh-cw", "up": "arrow-up", "back": "arrow-left", "next": "chevron-right", "previous": "chevron-left", "done": "check", "web": "globe", "world": "globe", "sound": "volume-2", "stop": "square", "photo": "image", "chat": "message-square", "message": "message-square", "notification": "bell", "idea": "lightbulb", "external": "external-link", "home": "house", "alert-triangle": "triangle-alert"};

const kebab = (name: string) =>
  name
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/([A-Za-z])(\d)/gu, "$1-$2")
    .replace(/[\s_]+/gu, "-")
    .toLowerCase();

const has = (key: string) => Object.prototype.hasOwnProperty.call(VIEW_ICONS, key);
let squashed: Map<string, string> | null = null;
/** Catalog keys by their letters and digits alone, for names whose hyphens can't be guessed from PascalCase ("Grid2x2" → "grid-2x2"). */
function bySquashedName(key: string): string | undefined {
  if (!squashed) {
    squashed = new Map();
    for (const name of Object.keys(VIEW_ICONS)) squashed.set(name.replace(/-/gu, ""), name);
  }
  return squashed.get(key.replace(/-/gu, ""));
}

const iconNameCache = new Map<string, string | null>();

/** The catalog key a view's icon name draws ("trash-2", "Trash2", "Trash2Icon", "LucideTrash2"), or null when no icon has that name. */
export function viewIconName(name: string): string | null {
  const cached = iconNameCache.get(name);
  if (cached !== undefined) return cached;
  const key = kebab(name);
  const bare = key.replace(/^lucide-/u, "").replace(/-?icon$/u, "");
  let resolved: string | null = null;
  for (const candidate of [key, ICON_ALIASES[key], LUCIDE_ALIASES[key], bare, ICON_ALIASES[bare], LUCIDE_ALIASES[bare]]) {
    if (candidate && has(candidate)) {
      resolved = candidate;
      break;
    }
  }
  if (resolved === null) resolved = bySquashedName(key) ?? bySquashedName(bare) ?? null;
  if (iconNameCache.size > 512) iconNameCache.clear();
  iconNameCache.set(name, resolved);
  return resolved;
}

/** Up to five icon names close to `name`, for a problem message. */
export function nearIconNames(name: string): string[] {
  const words = kebab(name).split("-").filter((w) => w.length > 2);
  const scored: Array<[string, number]> = [];
  for (const candidate of Object.keys(VIEW_ICONS)) {
    const parts = candidate.split("-").filter((part) => part.length > 2);
    const score = words.reduce((n, w) => n + (candidate.includes(w) ? w.length : 0), 0) + parts.reduce((n, part) => n + (words.some((w) => w.includes(part)) ? part.length : 0), 0);
    if (score > 0) scored.push([candidate, score * 100 - candidate.length]);
  }
  return scored.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n]) => n);
}

const ICON_USE_RE = /(?:<Icon\b[^>]*?\bname|\bicon(?:Right)?)\s*(?:=\s*\{?\s*|:\s*)["'`]([^"'`$]+)["'`]/gu;

/** Icon names written as literals in a view's source that no icon has, with close names to use. */
export function iconProblems(source: string): Array<{ message: string; line: number }> {
  const problems: Array<{ message: string; line: number }> = [];
  let at = 0;
  let line = 1;
  for (const match of source.matchAll(ICON_USE_RE)) {
    const name = match[1]!;
    if (viewIconName(name)) continue;
    const near = nearIconNames(name);
    const idx = match.index ?? 0;
    while (at < idx) {
      const nl = source.indexOf("\n", at);
      if (nl < 0 || nl >= idx) break;
      line++;
      at = nl + 1;
    }
    at = idx;
    problems.push({ message: `No icon is named "${name}"${near.length ? `; close names: ${near.join(", ")}` : ""}. Icons use Lucide's kebab-case names.`, line });
  }
  return problems;
}
