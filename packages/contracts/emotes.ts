export const EMOTES_PATH = "/api/emotes";

export const EMOTE_PROVIDERS = ["7tv", "bttv"] as const;
export type EmoteProvider = (typeof EMOTE_PROVIDERS)[number];

export const EMOTE_PROVIDER_LABELS: Record<EmoteProvider, string> = { "7tv": "7TV", bttv: "BetterTTV" };

export type Emote = {
  name: string;
  provider: EmoteProvider;
  id: string;
  animated: boolean;
  w: number;
  h: number;
};

export type EmoteRef = { provider: EmoteProvider; id: string; name: string };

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

export const emoteImageUrl = (emote: Pick<Emote, "provider" | "id">): string =>
  emote.provider === "7tv"
    ? `https://cdn.7tv.app/emote/${emote.id}/2x.webp`
    : `https://cdn.betterttv.net/emote/${emote.id}/2x.webp`;

export const emotePageUrl = (emote: Pick<Emote, "provider" | "id">): string =>
  emote.provider === "7tv" ? `https://7tv.app/emotes/${emote.id}` : `https://betterttv.com/emotes/${emote.id}`;

const EMOTE_SHORTCODE_RE = /:([A-Za-z0-9_]{2,32}):/g;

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

export type EmoteLookup = {
  shown: ReadonlyMap<string, Emote>;
  known: ReadonlySet<string>;
};

export const EMPTY_EMOTE_LOOKUP: EmoteLookup = { shown: new Map(), known: new Set() };

export const emoteLookup = (list: EmoteList | null, enabled: boolean): EmoteLookup => {
  if (!list) return EMPTY_EMOTE_LOOKUP;
  const known = new Set<string>([...list.emotes.map((e) => e.name), ...list.blocked]);
  const shown = enabled ? new Map(list.emotes.map((e) => [e.name, e] as const)) : new Map<string, Emote>();
  return { shown, known };
};

export const plainEmoteText = (text: string, lookup: EmoteLookup): string => {
  if (lookup.known.size === 0 || !text.includes(":")) return text;
  return text.replace(EMOTE_SHORTCODE_RE, (whole, name: string) => (lookup.known.has(name) && !lookup.shown.has(name) ? name : whole));
};

export const emotesInText = (text: string, lookup: EmoteLookup): Emote[] => {
  if (lookup.shown.size === 0 || !text.includes(":")) return [];
  const out = new Map<string, Emote>();
  for (const match of text.matchAll(EMOTE_SHORTCODE_RE)) {
    const emote = lookup.shown.get(match[1]!);
    if (emote) out.set(emote.name, emote);
  }
  return [...out.values()];
};

export const reactionText = (reaction: string): string => emoteShortcodeName(reaction) ?? reaction;

export const emoteReportMessage = (emote: EmoteRef): string =>
  `Emote report: ${emote.name} (${EMOTE_PROVIDER_LABELS[emote.provider]} ${emote.id}) ${emotePageUrl(emote)}`;

export type EmoteAccess = { animated: string[]; still: string[] };

export const emoteAccessOf = (list: EmoteList): EmoteAccess => ({
  animated: list.emotes.filter((e) => e.animated).map((e) => e.name),
  still: list.emotes.filter((e) => !e.animated).map((e) => e.name),
});

export const renderEmoteAccess = (access: EmoteAccess | undefined): string | undefined => {
  if (!access || access.animated.length + access.still.length === 0) return undefined;
  const [first, second = first] = [...access.animated, ...access.still];
  return [
    `Emotes are on: the user chose Twitch-style emotes over emoji, so use emotes where you'd use an emoji, and no emoji. Write one as \`:name:\` in your text (\`shipped it :${first}:\`), and react with one through \`tools.react\` (\`emoji: ":${second}:"\`). Names are case-sensitive; any other name shows as plain text.`,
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
