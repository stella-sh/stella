/**
 * Twitch-style emotes from 7TV and BetterTTV, used in place of emoji when the user turns on
 * Emotes. Stella writes one as `:name:` in a message and as `react #N :name:` in a reply's
 * `refs` block. Messages keep only that name: the approved list (served by the backend at
 * `EMOTES_PATH`, changeable without an app update) pins each name to one provider and emote id
 * and never points it elsewhere, and its blocklist pulls one. Images load from the provider's
 * CDN when shown and are cached only on the device. Names the list doesn't approve stay text.
 */

export const EMOTES_PATH = "/api/emotes";

export const EMOTE_PROVIDERS = ["7tv", "bttv"] as const;
export type EmoteProvider = (typeof EMOTE_PROVIDERS)[number];

export const EMOTE_PROVIDER_LABELS: Record<EmoteProvider, string> = { "7tv": "7TV", bttv: "BetterTTV" };

/** One approved emote. `w`×`h` is its shape (the provider's 1x size), for laying it out before it loads. */
export type Emote = {
  name: string;
  provider: EmoteProvider;
  id: string;
  animated: boolean;
  w: number;
  h: number;
};

export type EmoteRef = { provider: EmoteProvider; id: string; name: string };

/** What `EMOTES_PATH` serves: the approved emotes, and the names the blocklist pulled (shown as text). */
export type EmoteList = {
  revision: string;
  emotes: Emote[];
  blocked: string[];
};

const NAME_RE = /^[A-Za-z0-9_]{2,32}$/;
const ID_RE = /^[A-Za-z0-9]{8,40}$/;

export const isEmoteName = (value: string): boolean => NAME_RE.test(value);
export const isEmoteProvider = (value: unknown): value is EmoteProvider =>
  typeof value === "string" && (EMOTE_PROVIDERS as readonly string[]).includes(value);
export const isEmoteId = (value: string): boolean => ID_RE.test(value);

/** The provider CDN address of an emote's image at twice its 1x size (sharp at the chat's text size on a 2x screen). */
export const emoteImageUrl = (emote: Pick<Emote, "provider" | "id">): string =>
  emote.provider === "7tv"
    ? `https://cdn.7tv.app/emote/${emote.id}/2x.webp`
    : `https://cdn.betterttv.net/emote/${emote.id}/2x.webp`;

/** The emote's page on its provider's site. */
export const emotePageUrl = (emote: Pick<Emote, "provider" | "id">): string =>
  emote.provider === "7tv" ? `https://7tv.app/emotes/${emote.id}` : `https://betterttv.com/emotes/${emote.id}`;

/** A `:name:` shortcode as rune-kit Markdown finds them: ASCII letters, digits and `_` between two colons. */
export const EMOTE_SHORTCODE_RE = /:([A-Za-z0-9_]{2,32}):/g;

/** `:catJAM:` → `catJAM`; anything else → null. */
export const emoteShortcodeName = (value: string): string | null => {
  const match = /^:([A-Za-z0-9_]{2,32}):$/.exec(value.trim());
  return match ? match[1]! : null;
};

export const emoteShortcode = (name: string): string => `:${name}:`;

const readEmote = (value: unknown): Emote | null => {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== "string" || !isEmoteName(v.name)) return null;
  if (!isEmoteProvider(v.provider) || typeof v.id !== "string" || !isEmoteId(v.id)) return null;
  const size = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 512 ? n : 32);
  return { name: v.name, provider: v.provider, id: v.id, animated: v.animated === true, w: size(v.w), h: size(v.h) };
};

/** A served list, checked: unknown fields dropped, a name approved twice keeps its first entry. */
export const readEmoteList = (value: unknown): EmoteList | null => {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.revision !== "string" || !Array.isArray(v.emotes)) return null;
  const blocked = Array.isArray(v.blocked) ? v.blocked.filter((n): n is string => typeof n === "string" && isEmoteName(n)) : [];
  const pulled = new Set(blocked);
  const seen = new Set<string>();
  const emotes: Emote[] = [];
  for (const raw of v.emotes) {
    const emote = readEmote(raw);
    if (!emote || seen.has(emote.name) || pulled.has(emote.name)) continue;
    seen.add(emote.name);
    emotes.push(emote);
  }
  return { revision: v.revision, emotes, blocked };
};

/** How a client shows `:name:` shortcodes: approved ones drawn (when Emotes is on), list names as plain text. */
export type EmoteLookup = {
  /** On, with the list loaded: these names draw as emotes. */
  shown: ReadonlyMap<string, Emote>;
  /** Every name the list knows (approved or blocked): when not drawn, its shortcode shows as the bare name. */
  known: ReadonlySet<string>;
};

export const EMPTY_EMOTE_LOOKUP: EmoteLookup = { shown: new Map(), known: new Set() };

export const emoteLookup = (list: EmoteList | null, enabled: boolean): EmoteLookup => {
  if (!list) return EMPTY_EMOTE_LOOKUP;
  const known = new Set<string>([...list.emotes.map((e) => e.name), ...list.blocked]);
  const shown = enabled ? new Map(list.emotes.map((e) => [e.name, e] as const)) : new Map<string, Emote>();
  return { shown, known };
};

/** Each shortcode the list knows but doesn't draw becomes its bare name (`:Sadge:` → `Sadge`); others stay as written. */
export const plainEmoteText = (text: string, lookup: EmoteLookup): string => {
  if (lookup.known.size === 0 || !text.includes(":")) return text;
  return text.replace(EMOTE_SHORTCODE_RE, (whole, name: string) => (lookup.known.has(name) && !lookup.shown.has(name) ? name : whole));
};

/** The emotes `text` draws, first appearance order, for "Report emote". */
export const emotesInText = (text: string, lookup: EmoteLookup): Emote[] => {
  if (lookup.shown.size === 0 || !text.includes(":")) return [];
  const out = new Map<string, Emote>();
  for (const match of text.matchAll(EMOTE_SHORTCODE_RE)) {
    const emote = lookup.shown.get(match[1]!);
    if (emote) out.set(emote.name, emote);
  }
  return [...out.values()];
};

/** The text a reaction shows when it isn't drawn: an emote's bare name, an emoji as is. */
export const reactionText = (reaction: string): string => emoteShortcodeName(reaction) ?? reaction;

/** The feedback message a "Report emote" sends. */
export const emoteReportMessage = (emote: EmoteRef): string =>
  `Emote report: ${emote.name} (${EMOTE_PROVIDER_LABELS[emote.provider]} ${emote.id}) ${emotePageUrl(emote)}`;

/** What Stella is told when Emotes is on: the approved names, animated first. */
export type EmoteAccess = { animated: string[]; still: string[] };

export const emoteAccessOf = (list: EmoteList): EmoteAccess => ({
  animated: list.emotes.filter((e) => e.animated).map((e) => e.name),
  still: list.emotes.filter((e) => !e.animated).map((e) => e.name),
});

export const renderEmoteAccess = (access: EmoteAccess | undefined): string | undefined => {
  if (!access || access.animated.length + access.still.length === 0) return undefined;
  const [first, second = first] = [...access.animated, ...access.still];
  return [
    `Emotes are on: the user chose Twitch-style emotes over emoji, so use emotes where you'd use an emoji, and no emoji. Write one as \`:name:\` in your text (\`shipped it :${first}:\`), and react with one in the refs block (\`react #142 :${second}:\`). Names are case-sensitive; any other name shows as plain text.`,
    `Animated: ${access.animated.join(" ")}`,
    ...(access.still.length ? [`Still: ${access.still.join(" ")}`] : []),
  ].join("\n");
};

export const readEmoteAccess = (value: unknown): EmoteAccess | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  const names = (list: unknown) => (Array.isArray(list) ? list.filter((n): n is string => typeof n === "string" && isEmoteName(n)).slice(0, 300) : []);
  const access = { animated: names(v.animated), still: names(v.still) };
  return access.animated.length + access.still.length > 0 ? access : undefined;
};
