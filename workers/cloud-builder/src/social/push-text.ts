import { SOCIAL_PUSH_CATALOG } from "./push-strings.generated.js";

/** English for every Messages push phrase; a catalog that lacks one falls back here. Keys match `messages.push.*` in the app catalogs. */
export const SOCIAL_PUSH_ENGLISH = {
  groupTitle: "{name} · {group}",
  groupUntitled: "{name} · Group",
  channelTitle: "{name} · {team}/#{channel}",
  photo: "Photo",
  attachments: "{count} attachments",
  attachment: "Sent an attachment",
  newMessage: "New message",
  someone: "Someone",
  friendsTitle: "Friends",
  friendRequest: "{name} (@{handle}) sent you a friend request",
  friendAccepted: "{name} (@{handle}) accepted your friend request",
  missedCall: "Missed call",
} as const;

export type SocialPushKey = keyof typeof SOCIAL_PUSH_ENGLISH;

/** A phrase by key with its arguments (names, titles, counts: never translated), or text given as-is. */
export type SocialPushPart = { key: SocialPushKey; args: Record<string, string> } | { text: string };

const catalogFor = (locale: string | null | undefined): Readonly<Record<string, string>> | undefined => {
  if (!locale) return undefined;
  const exact = SOCIAL_PUSH_CATALOG[locale];
  if (exact) return exact;
  const lower = locale.toLowerCase();
  const match = Object.keys(SOCIAL_PUSH_CATALOG).find((tag) => tag.toLowerCase() === lower);
  if (match) return SOCIAL_PUSH_CATALOG[match];
  return SOCIAL_PUSH_CATALOG[lower.split("-")[0]!];
};

export const renderSocialPush = (part: SocialPushPart, locale?: string | null): string => {
  if ("text" in part) return part.text;
  const template = catalogFor(locale)?.[part.key] ?? SOCIAL_PUSH_ENGLISH[part.key];
  return template.replace(/\{(\w+)\}/gu, (whole, name: string) => part.args[name] ?? whole);
};

/** What the phone gets in the push data to word it again itself: full catalog keys, or null where the text is given as-is. */
export const socialPushL10n = (part: SocialPushPart): { key: string; args: Record<string, string> } | null =>
  "text" in part ? null : { key: `messages.push.${part.key}`, args: part.args };
