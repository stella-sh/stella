import type { BackendErrorCode } from "@stella/contracts/backend/protocol";
import type {
  SocialAttachment,
  SocialMessagePreview,
  SocialPerson,
  SocialRole,
  SocialSystemEvent,
} from "@stella/contracts/backend/social";

export type HubKind = "dm" | "group" | "community";

export const HUB_ID_PATTERN = /^[dgc][a-z2-7]{25}$/u;
export const CHANNEL_ID_PATTERN = /^[a-z2-7]{10}$/u;
export const MAIN_CHANNEL = "main";

export type HubIdentity = SocialPerson & { ownerId: string };

export type HubLinkPreview = { url: string; title: string; description: string; siteName: string; imageAttachmentId: string | null };

export type HubActivity = { personId: string; kind: "typing" | "stella"; until: number };

export type HubMessage = {
  id: string;
  seq: number;
  channelId: string;
  rev: number;
  authorId: string | null;
  via?: "stella";
  text: string;
  attachments: SocialAttachment[];
  replyTo: SocialMessagePreview | null;
  reactions: Array<{ emoji: string; people: string[]; emote?: { name: string; url: string } }>;
  mentions: string[];
  system: SocialSystemEvent | null;
  createdAt: number;
  editedAt: number | null;
  deleted: boolean;
  pinned: boolean;
  linkPreview: HubLinkPreview | null;
  /** Emote name → picture URL, for the `:name:` its text and reactions use. */
  emotes: Record<string, string>;
  /** Only when rendered for its author. */
  clientId?: string;
};

export type HubChannel = {
  id: string;
  name: string;
  lastSeq: number;
  lastAt: number;
  last: SocialMessagePreview | null;
  topic: string;
  private: boolean;
  joined: boolean;
  general: boolean;
  /** A call going on in this channel (social/calls). */
  call: { participants: number; startedAt: number } | null;
  /** The newest messages' seq and author (null for system lines), so a reader's unread can leave out its own, system lines and blocked people's. */
  recent?: HubRecent;
};

export type HubRecent = { seq: number; author: string | null }[];

/** How far back `recent` reaches; anything older in the gap counts as unread. */
export const HUB_RECENT_SEQS = 30;

/** Messages in (base, lastSeq] that count as unread for `me`. */
export const unreadBetween = (base: number, lastSeq: number, recent: HubRecent | undefined, me: string, blocked: ReadonlySet<string>): number => {
  if (lastSeq <= base) return 0;
  if (!recent) return lastSeq - base;
  let listed = 0;
  let counted = 0;
  for (const { seq, author } of recent) {
    if (seq <= base || seq > lastSeq) continue;
    listed += 1;
    if (author && author !== me && !blocked.has(author)) counted += 1;
  }
  return lastSeq - base - listed + counted;
};

export type HubMemberState = "active" | "left" | "removed" | "banned";

export type HubSummary = {
  hubId: string;
  kind: HubKind;
  title: string;
  pictureUrl: string | null;
  memberCount: number;
  createdAt: number;
  deleted: boolean;
  open: boolean;
  peerIds: string[];
  me: { role: SocialRole; state: HubMemberState; joinedAt: number } | null;
  channels: HubChannel[];
};

export type HubDelivery = {
  hubId: string;
  personId: string;
  rev: number;
  summary: HubSummary;
  messages: HubMessage[];
  people: HubPerson[];
  focused: string[];
};

export type HubPerson = SocialPerson & { activeAt?: number; awayAt?: number; showActive?: boolean };

export type HubStorage = { personId: string; hubId: string; bytes: number; version: number };
export type HubOk<T> = { ok: true; value: T };
export type HubFail = { ok: false; code: BackendErrorCode; message: string; reason?: string };
export type HubResult<T> = HubOk<T> | HubFail;

export class HubError extends Error {
  readonly code: BackendErrorCode;
  constructor(code: BackendErrorCode, message: string, readonly reason?: string) {
    super(message);
    this.code = code;
  }
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export const randomBase32 = (length: number): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const byte of bytes) out += BASE32[byte & 31];
  return out;
};

export const base32OfDigest = async (text: string, length: number): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let out = "";
  for (let index = 0; out.length < length; index += 1) out += BASE32[digest[index % digest.length]! & 31];
  return out;
};

export const newGroupHubId = (): string => `g${randomBase32(25)}`;
export const newCommunityHubId = (): string => `c${randomBase32(25)}`;
export const dmHubId = async (a: string, b: string): Promise<string> =>
  `d${await base32OfDigest(`social-dm:${[a, b].sort().join(":")}`, 25)}`;
export const newChannelId = (): string => randomBase32(10);

export const hubKindOf = (hubId: string): HubKind =>
  hubId.startsWith("d") ? "dm" : hubId.startsWith("g") ? "group" : "community";

export const conversationIdOf = (hubId: string, channelId: string): string =>
  channelId === MAIN_CHANNEL ? hubId : `${hubId}:${channelId}`;

export const parseConversationId = (value: string): { hubId: string; channelId: string } | null => {
  const [hubId, channelId, extra] = value.split(":");
  if (!hubId || extra !== undefined || !HUB_ID_PATTERN.test(hubId)) return null;
  const kind = hubKindOf(hubId);
  if (kind === "community") return channelId && CHANNEL_ID_PATTERN.test(channelId) ? { hubId, channelId } : null;
  return channelId === undefined ? { hubId, channelId: MAIN_CHANNEL } : null;
};

export const socialAttachmentKey = (hubId: string, attachmentId: string): string => `social/hubs/${hubId}/${attachmentId}`;
/** Derived objects stored next to an attachment: its thumbnail, or a marker that one can't be made. */
export const SOCIAL_THUMB_SUFFIX = ".thumb";
export const SOCIAL_NO_THUMB_SUFFIX = ".nothumb";
export const socialPictureKey = (pictureId: string): string => `social/pictures/${pictureId}`;
export const SOCIAL_PICTURE_PATH = "/api/social/picture/";
const CONFUSABLES: Record<string, string> = { "0": "o", "1": "l", "!": "l", "|": "l", "3": "e", "4": "a", "@": "a", "5": "s", "$": "s", "7": "t", "і": "i", "ӏ": "l", "е": "e", "а": "a", "ѕ": "s", "т": "t", "с": "c", "о": "o" };

/** True when a display name reads as "Stella" (alone, as one of its words, or spaced out), so a bare "stella" in text is ambiguous. */
export const nameReadsStella = (name: string): boolean => {
  const folded = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/./gu, (char) => CONFUSABLES[char] ?? char);
  const lookalike = (word: string): boolean => /^ste+[li]+a+$/u.test(word);
  return folded.split(/[^\p{L}]+/u).some(lookalike) || lookalike(folded.replace(/[^\p{L}]+/gu, ""));
};

const NOT_ADDRESSED = [
  /```[\s\S]*?(?:```|$)/gu,
  /`[^`\n]*`/gu,
  /<[^>\n]*>/gu,
  /\b[a-z][a-z0-9+.-]*:\/\/\S*/giu,
  /\bwww\.\S*/giu,
  /\S+@\S+\.\S+/gu,
  /\S*[\\/]\S*/gu,
  /\S*\w\.\w\S*/gu,
];
const BEFORE = String.raw`(?:^|[\s(\[{"“‘,;:!?])`;
const AFTER = String.raw`(?=$|[\s)\]}"”’,;:!?]|\.(?:\s|$))`;
const STELLA_HANDLE = new RegExp(`${BEFORE}@stella${AFTER}`, "iu");
const STELLA_WORD = new RegExp(`${BEFORE}stella${AFTER}`, "iu");

/** How a message asks for Stella: "handle" (@stella), "word" (the standalone word, ambiguous next to someone named Stella) or null. Links, emails, paths and code never count. */
export const stellaAsked = (text: string): "handle" | "word" | null => {
  let plain = text;
  for (const pattern of NOT_ADDRESSED) plain = plain.replace(pattern, " ");
  return STELLA_HANDLE.test(plain) ? "handle" : STELLA_WORD.test(plain) ? "word" : null;
};
