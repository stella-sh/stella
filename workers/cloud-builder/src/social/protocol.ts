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
  reactions: Array<{ emoji: string; people: string[] }>;
  mentions: string[];
  system: SocialSystemEvent | null;
  createdAt: number;
  editedAt: number | null;
  deleted: boolean;
  pinned: boolean;
  linkPreview: HubLinkPreview | null;
  /** Emote name → picture URL, for the `:name:` its text and reactions use. */
  emotes: Record<string, string>;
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

export type HubPerson = SocialPerson & { activeAt?: number; showActive?: boolean };

export type HubOk<T> = { ok: true; value: T };
export type HubFail = { ok: false; code: BackendErrorCode; message: string };
export type HubResult<T> = HubOk<T> | HubFail;

export class HubError extends Error {
  readonly code: BackendErrorCode;
  constructor(code: BackendErrorCode, message: string) {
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
export const socialPictureKey = (pictureId: string): string => `social/pictures/${pictureId}`;
export const SOCIAL_PICTURE_PATH = "/api/social/picture/";