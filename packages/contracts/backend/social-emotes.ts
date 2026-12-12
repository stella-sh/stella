import type { SocialPerson } from "./social.js";

export const SOCIAL_EMOTE_LIMITS = {
  promptMaxChars: 200,
  nameMinChars: 2,
  nameMaxChars: 32,
  perPerson: 100,
  perTeam: 200,
  /** Edge of the stored picture: crisp at 24–64 px on 2x screens. */
  pictureEdge: 256,
} as const;

export const SOCIAL_EMOTE_NAME_PATTERN = /^[a-z0-9_]{2,32}$/u;

/** `:name:` as written in a message; group 1 is the name. */
export const SOCIAL_EMOTE_IN_TEXT = /:([a-z0-9_]{2,32}):/gu;

export const SOCIAL_EMOTE_REACTION = /^:([a-z0-9_]{2,32}):$/u;

/** One of the viewer's own emotes. Its picture URL is public and never changes. */
export type SocialEmote = {
  id: string;
  name: string;
  url: string;
  createdAt: number;
};

export type SocialTeamEmote = {
  name: string;
  url: string;
  addedBy: SocialPerson | null;
  addedAt: number;
};

/** A freshly made picture, not kept yet: `preview` draws at once, `url` once it is kept. */
export type SocialEmoteDraft = {
  draftId: string;
  url: string;
  preview: string;
  name: string;
};

type Ok = { ok: true };

export type SocialEmoteCalls = {
  /** Makes a picture from a description with the image model, subscribers only, using the caller's credit balance. */
  "social.makeEmote": { args: { prompt: string }; result: SocialEmoteDraft };
  "social.keepEmote": { args: { draftId: string; name: string }; result: SocialEmote };
  /** "Add to mine": copies an emote seen anywhere (a message, a reaction, a Team) by its picture; no generation. */
  "social.addEmote": { args: { url: string; name: string }; result: SocialEmote };
  "social.renameEmote": { args: { emoteId: string; name: string }; result: SocialEmote };
  "social.deleteEmote": { args: { emoteId: string }; result: Ok };
  /** A Team's emotes, plus pictures its admins removed (they no longer draw in its channels). */
  "social.teamEmotes": {
    args: { communityId: string };
    result: { emotes: SocialTeamEmote[]; removed: string[]; canRemove: boolean };
  };
  "social.addTeamEmote": { args: { communityId: string; emoteId: string }; result: SocialTeamEmote };
  "social.removeTeamEmote": { args: { communityId: string; name: string }; result: Ok };
};

export type SocialEmoteViews = {
  "social.emotes": { args: Record<string, never>; result: { emotes: SocialEmote[] } };
};

const STOP_WORDS = new Set(
  "a an the of with and or but in on at to for from by is it its it's that this some very really holding having doing being who which while as like into onto over under just my our your their his her".split(" "),
);

/** Folds text to emote-name characters: lowercase ASCII letters, digits and `_`. */
export const foldEmoteName = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, SOCIAL_EMOTE_LIMITS.nameMaxChars)
    .replace(/_+$/u, "");

/** A short name from what someone typed: its first two meaningful words ("a tired cat holding coffee" → tired_cat). */
export const suggestEmoteName = (prompt: string): string => {
  const words = foldEmoteName(prompt)
    .split("_")
    .filter((word) => word && !STOP_WORDS.has(word));
  const name = foldEmoteName(words.slice(0, 2).join("_"));
  return name.length >= SOCIAL_EMOTE_LIMITS.nameMinChars ? name : "emote";
};

/** `name`, or `name_2`, `name_3`… the first one `taken` refuses. */
export const freeEmoteName = (name: string, taken: (candidate: string) => boolean): string => {
  if (!taken(name)) return name;
  for (let n = 2; n < 1_000; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${name.slice(0, SOCIAL_EMOTE_LIMITS.nameMaxChars - suffix.length)}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  return `${name.slice(0, 20)}_${Date.now().toString(36)}`;
};

/** The `:name:` emotes a text uses, each once, in order. */
export const emoteNamesIn = (text: string): string[] => {
  if (!text.includes(":")) return [];
  const seen = new Set<string>();
  for (const match of text.matchAll(SOCIAL_EMOTE_IN_TEXT)) seen.add(match[1]!);
  return [...seen];
};