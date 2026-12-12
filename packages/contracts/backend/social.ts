export const SOCIAL_LIMITS = {
  handleMinChars: 3,
  handleMaxChars: 20,
  nameMaxChars: 40,
  bioMaxChars: 160,
  nicknameMaxChars: 40,
  statusMaxChars: 80,
  titleMaxChars: 80,
  channelNameMaxChars: 32,
  channelTopicMaxChars: 250,
  pinsPerConversationMax: 50,
  searchPageMax: 50,
  typingTtlMs: 6_000,
  messageMaxChars: 4_000,
  attachmentsPerMessage: 10,
  attachmentMaxBytes: 100 * 1024 * 1024,
  reportNoteMaxChars: 1_000,
  friendsMax: 1_000,
  pendingRequestsMax: 100,
  groupMaxMembers: 50,
  communityMaxMembers: 2_000,
  communityMaxChannels: 50,
  communitiesPerPersonMax: 100,
  distinctReactionsPerMessage: 20,
  historyPageMax: 100,
  liveWindowMessages: 60,
  membersPageMax: 100,
} as const;

export const SOCIAL_HANDLE_PATTERN = /^[a-z0-9_]{3,20}$/u;
/** A normalised channel name: letters, combining marks and digits of any script, "-" and "_", starting with a letter or digit, at most 32 characters. */
export const SOCIAL_CHANNEL_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]{0,31}$/u;
export const SOCIAL_PERSON_ID_PATTERN = /^p_[a-z2-7]{26}$/u;
export const SOCIAL_CLIENT_ID_PATTERN = /^[\w.:-]{8,80}$/u;

export const normalizeSocialHandle = (value: string): string => value.trim().replace(/^@/u, "").toLowerCase();

/** What the server stores for a typed channel name (NFKC, lowercase, spaces to "-", leading "#" dropped); test the result with SOCIAL_CHANNEL_NAME_PATTERN. */
export const normalizeSocialChannelName = (value: string): string =>
  value.normalize("NFKC").trim().replace(/^#+/u, "").trim().toLowerCase().replace(/\s+/gu, "-");

export const isSocialHandle = (value: string): boolean => SOCIAL_HANDLE_PATTERN.test(value);

export type SocialPresence = "online" | "idle" | "offline";

/** A person as other people see them. `id` is a public id, never the account id. */
export type SocialPerson = {
  id: string;
  handle: string;
  name: string;
  avatarUrl: string | null;
  /** Present only where the viewer may see it (a friend or teammate who shows when they are active). */
  presence?: SocialPresence;
  status?: string;
};

export type SocialRelation = "self" | "friend" | "outgoing" | "incoming" | "blocked" | "none";

export type SocialRequestPolicy = "everyone" | "shared" | "nobody";

export type SocialProfile = SocialPerson & {
  bio: string;
  requestPolicy: SocialRequestPolicy;
  showActive: boolean;
  createdAt: number;
  /** Account-wide Messages notifications, set with `social.setNotify` without a conversation or team; caps every per-conversation setting. */
  notify?: SocialNotify;
};

export type SocialNotify = "all" | "mentions" | "none";

export type SocialContact = SocialPerson & {
  relation: SocialRelation;
  /** The viewer's own private name for this person; Stella matches it too. */
  nickname: string | null;
  since: number;
  dmConversationId: string | null;
  /** The viewer may open a direct conversation: a friend or teammate with no block either way. */
  canMessage?: boolean;
};

export type SocialConversationKind = "dm" | "group" | "channel";

export type SocialMessagePreview = {
  seq: number;
  at: number;
  authorId: string | null;
  authorName: string;
  /** Shown next to the name so a look-alike name can't pass as someone else. */
  authorHandle: string | null;
  /** English fallback; for a system event build the line from `system` and `names` like the timeline does. */
  text: string;
  system?: SocialSystemEvent | null;
  /** Display names for the people a system event names, by person id. */
  names?: Record<string, string>;
  /** Set when the message has files and no text, so the list can word it per locale (`text` stays the English fallback). */
  attachments?: { count: number; image: boolean; name: string };
  /** Emote name → picture URL for the `:name:` in `text`, as on SocialMessage. */
  emotes?: Record<string, string>;
};

export type SocialConversation = {
  id: string;
  kind: SocialConversationKind;
  title: string;
  /** Group picture or, for a direct conversation, the other person's. */
  avatarUrl: string | null;
  peer: SocialPerson | null;
  communityId: string | null;
  memberCount: number;
  last: SocialMessagePreview | null;
  lastReadSeq: number;
  unread: number;
  mentioned: boolean;
  notify: SocialNotify;
  /** False once the viewer left, was removed or blocked the other person: history stays readable, sending is refused. */
  canSend: boolean;
  sortAt: number;
  /** Channels only. A team's open channels can be listed before joining; private ones appear only to their members. */
  joined: boolean;
  private: boolean;
  topic: string;
  /** A call going on in this conversation right now. */
  call: { callId: string; participants: number; startedAt: number } | null;
};

export type SocialRole = "owner" | "admin" | "member";

export type SocialCommunity = {
  id: string;
  name: string;
  iconUrl: string | null;
  memberCount: number;
  role: SocialRole;
  notify: SocialNotify;
  /** The channels the viewer has joined. `social.browseChannels` lists the rest. */
  channels: SocialConversation[];
};

export type SocialInbox = {
  me: SocialProfile | null;
  /** Suspended accounts read but cannot send, add people or create anything. */
  standing: "ok" | "limited" | "suspended";
  conversations: SocialConversation[];
  communities: SocialCommunity[];
  incomingRequests: SocialContact[];
  outgoingRequests: SocialContact[];
  unread: number;
  /**
   * This server can carry calls (it has a Realtime app to relay them). Absent (an older server) reads as false:
   * no call buttons, rings or call bar; call lines already in a conversation still show.
   */
  callsAvailable?: boolean;
  /** This account has a live plan (calls and creating emotes). Existing emotes are free. */
  subscriber?: boolean;
};

export type SocialAttachment = {
  id: string;
  name: string;
  contentType: string;
  bytes: number;
  width?: number;
  height?: number;
};

/** `emoji` is one emoji or an emote written `:name:`. */
/**
 * One reaction chip. `emoji` is its identity: a standard emoji, `emote:<pictureId>` for an emote (two people's
 * different `:cat:` emotes are two chips), or a legacy `:name:` drawn from the message's `emotes`. `emote` is what an
 * emote reaction draws and is called. To react with your own emote, send `:name:` (resolved like a message's text);
 * to join or leave a chip, send its `emoji`.
 */
export type SocialReaction = { emoji: string; count: number; mine: boolean; emote?: { name: string; url: string } };

export type SocialLinkPreview = {
  url: string;
  title: string;
  description: string;
  siteName: string;
  imageAttachmentId: string | null;
};

export type SocialSystemEvent =
  | { event: "created"; actorId: string }
  | { event: "joined"; actorId: string }
  | { event: "added"; actorId: string; targetIds: string[] }
  | { event: "left"; actorId: string }
  | { event: "removed"; actorId: string; targetId: string }
  | { event: "renamed"; actorId: string; title: string }
  | { event: "pinned"; actorId: string; seq: number }
  | { event: "call_started"; actorId: string }
  /** `durationMs` 0: nobody answered. `startedBy`: who placed the call (absent on calls before it was recorded). */
  | { event: "call_ended"; durationMs: number; startedBy?: string };

export type SocialMessage = {
  id: string;
  seq: number;
  authorId: string | null;
  /** Set when the author's Stella wrote and sent it for them. */
  via?: "stella";
  /** Only on your own messages: the clientId you sent it with, so an outbox can match a send whose answer was lost. */
  clientId?: string;
  text: string;
  attachments: SocialAttachment[];
  replyTo: SocialMessagePreview | null;
  reactions: SocialReaction[];
  mentionsMe: boolean;
  pinned: boolean;
  linkPreview: SocialLinkPreview | null;
  /** What the `:name:` emotes in its text draw as (name → picture URL), the sender's, fixed at send and edit. Reactions carry their own. */
  emotes?: Record<string, string>;
  system: SocialSystemEvent | null;
  createdAt: number;
  editedAt: number | null;
  deleted: boolean;
};

/** The newest messages of one conversation, kept live on every device. Older ones come from `social.history`. */
export type SocialActivity = { personId: string; kind: "typing" | "stella" };

/** Shown to the sender alone after an @stella mention: needs_computer (the turn needs their computer), failed (couldn't start, failed or was canceled without a reply), timed_out (no reply yet within the bound; a late reply still posts and clears it). */
export type SocialStellaNotice = "needs_computer" | "failed" | "timed_out";

export type SocialThread = {
  conversation: SocialConversation | null;
  messages: SocialMessage[];
  people: Record<string, SocialPerson>;
  hasOlder: boolean;
  /** Who is typing, and whose Stella is working on a reply here, right now. Empty when read with `activity: false`. */
  activity: SocialActivity[];
  /** Seen only by this person: why their own Stella couldn't answer here. */
  stellaNotice?: SocialStellaNotice;
  /**
   * Current copies of messages older than `messages` that changed recently (edited, deleted or removed, reacted to, pinned),
   * for clients holding older pages: the last 50, newest change last, one per seq. Deleted ones have `deleted: true` and no text.
   */
  changed?: SocialMessage[];
};

export type SocialSearchHit = {
  conversationId: string;
  conversationTitle: string;
  message: SocialMessage;
};

export type SocialMember = SocialPerson & { role: SocialRole; joinedAt: number; relation: SocialRelation; canMessage?: boolean };

export type SocialInvite = {
  code: string;
  url: string;
  createdAt: number;
  expiresAt: number | null;
  maxUses: number | null;
  uses: number;
};

/** `from`: who made the link (a Team's admin, a group's owner). */
export type SocialInvitePreview =
  | { kind: "friend"; person: SocialPerson; relation: SocialRelation }
  | { kind: "community"; community: { id: string; name: string; iconUrl: string | null; memberCount: number }; joined: boolean; from?: SocialPerson | null }
  | { kind: "group"; group: { id: string; title: string; iconUrl: string | null; memberCount: number }; joined: boolean; from?: SocialPerson | null };

/** Invite codes: 16 random base32 characters (12 on the first links made). */
export const SOCIAL_INVITE_CODE_PATTERN = /^[a-z2-7]{12}(?:[a-z2-7]{4})?$/u;

/** `GET <backend>/api/social/invite/<code>`: what stella.sh/i/<code> shows before anyone signs in. */
export const SOCIAL_PUBLIC_INVITE_PATH = "/api/social/invite/";

/**
 * The public answer for an invite code, the same for everyone who asks. Every unusable code (unknown, expired,
 * turned off, used up, its maker limited or gone) is `invalid`, in the same time. `busy`: too many lookups
 * from this network or overall (HTTP 429).
 */
export type SocialPublicInviteFrom = { name: string; handle: string; pictureUrl: string | null };
export type SocialPublicInvite =
  | { status: "ok"; kind: "friend"; from: SocialPublicInviteFrom }
  | { status: "ok"; kind: "group"; from: SocialPublicInviteFrom; group: { title: string; memberCount: number; pictureUrl: string | null } }
  | { status: "ok"; kind: "team"; from: SocialPublicInviteFrom; team: { name: string; memberCount: number; pictureUrl: string | null } }
  | { status: "invalid" }
  | { status: "busy"; retryAfterSec: number };

/** Where an invite link leads: a Team (by its id) or a group (by its conversation id). */
export type SocialInviteTarget = { communityId: string; groupId?: never } | { groupId: string; communityId?: never };

export const SOCIAL_REPORT_REASONS = ["spam", "harassment", "sexual", "violence", "self_harm", "illegal", "other"] as const;
export type SocialReportReason = (typeof SOCIAL_REPORT_REASONS)[number];

export type SocialReportTarget =
  | { kind: "message"; conversationId: string; seq: number }
  | { kind: "person"; personId: string }
  | { kind: "community"; communityId: string }
  | { kind: "emote"; pictureId: string; conversationId?: string };

export type SocialSendArgs = {
  conversationId: string;
  /** Made by the sender; a repeat with the same id returns the first result. */
  clientId: string;
  text: string;
  attachmentIds?: string[];
  replyToSeq?: number;
  /** The sending computer's device id (desktop only), so a Stella mention can run on that computer. */
  deviceId?: string;
};

export type SocialAttachmentUpload = {
  attachmentId: string;
  uploadUrl: string;
  headers: Record<string, string>;
  expiresAt: number;
};

type Ok = { ok: true };

export type SocialCalls = {
  "social.setProfile": {
    args: {
      handle?: string;
      name?: string;
      bio?: string;
      status?: string;
      showActive?: boolean;
      requestPolicy?: SocialRequestPolicy;
      avatarAttachmentId?: string | null;
    };
    result: SocialProfile;
  };
  "social.handleAvailable": { args: { handle: string }; result: { available: boolean; suggestion?: string } };
  "social.lookup": { args: { handle: string }; result: SocialContact | null };

  "social.requestFriend": { args: { personId: string }; result: { relation: SocialRelation } };
  "social.respondFriend": { args: { personId: string; accept: boolean }; result: { relation: SocialRelation } };
  "social.cancelFriendRequest": { args: { personId: string }; result: Ok };
  "social.removeFriend": { args: { personId: string }; result: Ok };
  "social.setNickname": { args: { personId: string; nickname: string | null }; result: Ok };
  "social.block": { args: { personId: string }; result: Ok };
  "social.unblock": { args: { personId: string }; result: Ok };
  /** Your add-me link: the current one, or a new one with `rotate` (the old one stops working). */
  "social.friendInvite": { args: { rotate?: boolean; maxUses?: number; expiresInMs?: number }; result: SocialInvite };
  /** Turns your add-me link off; `social.friendInvite` makes a new one when asked. */
  "social.revokeFriendInvite": { args: Record<string, never>; result: Ok };

  "social.openDm": { args: { personId: string }; result: { conversationId: string } };
  /**
   * `notAdded`: people who can't be added right now (one reason for every cause, never shown).
   * The creating calls take an optional `clientId`: a repeat with the same one returns the first result.
   */
  "social.createGroup": { args: { title?: string; memberIds: string[]; clientId?: string }; result: { conversationId: string; notAdded: string[] } };
  "social.updateGroup": { args: { conversationId: string; title?: string; avatarAttachmentId?: string | null }; result: Ok };
  "social.addMembers": { args: { conversationId: string; memberIds: string[] }; result: Ok & { notAdded: string[] } };
  "social.removeMember": { args: { conversationId: string; personId: string }; result: Ok };
  "social.leave": { args: { conversationId: string }; result: Ok };
  /** With neither id it sets the account-wide Messages setting; friend pushes need it at "all". */
  "social.setNotify": { args: { conversationId?: string; communityId?: string; notify: SocialNotify }; result: Ok };
  "social.typing": { args: { conversationId: string }; result: Ok };
  "social.markRead": { args: { conversationId: string; seq: number }; result: Ok };
  /** Says the viewer has this conversation open; repeated while it stays open so a channel keeps delivering to them. */
  "social.focus": { args: { conversationId: string | null }; result: Ok };
  "social.members": {
    args: { conversationId?: string; communityId?: string; cursor?: string; limit?: number };
    result: { members: SocialMember[]; cursor: string | null };
  };

  "social.send": { args: SocialSendArgs; result: { id: string; seq: number; createdAt: number } };
  "social.edit": { args: { conversationId: string; seq: number; text: string }; result: Ok };
  "social.delete": { args: { conversationId: string; seq: number }; result: Ok };
  "social.react": { args: { conversationId: string; seq: number; emoji: string; on: boolean }; result: Ok };
  /** One page of older messages (`beforeSeq`), newer ones (`afterSeq`) or the messages around one (`aroundSeq`). */
  "social.history": {
    args: { conversationId: string; beforeSeq?: number; afterSeq?: number; aroundSeq?: number; limit?: number };
    result: { messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean; hasNewer: boolean };
  };
  "social.pin": { args: { conversationId: string; seq: number; on: boolean }; result: Ok };
  "social.pins": {
    args: { conversationId: string };
    result: { messages: SocialMessage[]; people: Record<string, SocialPerson> };
  };
  "social.search": {
    args: { query: string; conversationId?: string; communityId?: string; fromPersonId?: string; beforeAt?: number; limit?: number };
    result: { hits: SocialSearchHit[]; people: Record<string, SocialPerson>; nextBeforeAt: number | null };
  };
  /** Without a conversation the upload can only become a picture (profile, group or team). */
  "social.attach": {
    /** `task`: the calling Stella task's thread id, set by the messages tool host so task limits apply. */
    args: { conversationId?: string; name: string; contentType: string; bytes: number; draftBytes?: number; width?: number; height?: number; task?: string };
    result: SocialAttachmentUpload;
  };
  "social.attachDriveFile": { args: { conversationId: string; path: string }; result: SocialAttachment };
  /** `variant: "thumb"`: an image's long edge scaled to at most 640 px; `variant` in the result says what the URL serves (an original when no thumbnail can be made). */
  "social.attachmentUrl": {
    args: { conversationId: string; attachmentId: string; variant?: "thumb" };
    result: { url: string; expiresAt: number; variant?: "thumb" | "original" };
  };

  "social.createCommunity": { args: { name: string; clientId?: string }; result: { communityId: string; conversationId: string } };
  "social.updateCommunity": { args: { communityId: string; name?: string; iconAttachmentId?: string | null }; result: Ok };
  "social.deleteCommunity": { args: { communityId: string }; result: Ok };
  "social.leaveCommunity": { args: { communityId: string }; result: Ok };
  "social.addCommunityMembers": { args: { communityId: string; memberIds: string[] }; result: Ok & { notAdded: string[] } };
  "social.createChannel": {
    args: { communityId: string; name: string; topic?: string; private?: boolean; clientId?: string };
    result: { conversationId: string };
  };
  "social.updateChannel": { args: { conversationId: string; name?: string; topic?: string }; result: Ok };
  "social.deleteChannel": { args: { conversationId: string }; result: Ok };
  "social.browseChannels": { args: { communityId: string }; result: { channels: SocialConversation[] } };
  "social.joinChannel": { args: { conversationId: string }; result: Ok };
  "social.setRole": { args: { communityId: string; personId: string; role: Exclude<SocialRole, "owner"> }; result: Ok };
  "social.kick": { args: { communityId: string; personId: string; ban?: boolean }; result: Ok };
  "social.unban": { args: { communityId: string; personId: string }; result: Ok };
  "social.bans": { args: { communityId: string }; result: { people: Array<SocialPerson & { bannedAt: number }> } };
  "social.removeMessage": { args: { conversationId: string; seq: number }; result: Ok };
  "social.createInvite": { args: SocialInviteTarget & { maxUses?: number; expiresInMs?: number; clientId?: string }; result: SocialInvite };
  "social.invites": { args: SocialInviteTarget; result: { invites: SocialInvite[] } };
  "social.revokeInvite": { args: SocialInviteTarget & { code: string }; result: Ok };
  "social.previewInvite": { args: { code: string }; result: SocialInvitePreview };
  "social.acceptInvite": { args: { code: string }; result: SocialInvitePreview & { conversationId?: string } };

  "social.report": {
    args: { target: SocialReportTarget; reason: SocialReportReason; note?: string; block?: boolean };
    result: Ok;
  };

  /** Stella's own tool, run where the account lives so desktop and cloud Stella behave the same. */
  "social.tool": { args: Record<string, unknown>; result: { text: string; conversationId?: string } };
};

export type SocialViews = {
  "social.awareness": { args: Record<string, never>; result: import("../messages-awareness.js").MessagesAwareness | null };
  "social.inbox": { args: Record<string, never>; result: SocialInbox };
  "social.contacts": { args: Record<string, never>; result: { friends: SocialContact[]; blocked: SocialContact[] } };
  /** `activity: false` leaves typing and Stella activity out (read them from social.activity), so typing doesn't re-send the thread. */
  "social.thread": { args: { conversationId: string; activity?: boolean }; result: SocialThread };
  "social.activity": { args: { conversationId: string }; result: { activity: SocialActivity[]; people: Record<string, SocialPerson> } };
};

export const SOCIAL_PUSH_KIND = "social-message" as const;

/** A push phrase the app can word again: `key` is a full catalog path (`messages.push.*`); names and titles arrive as args, untranslated. */
export type SocialPushText = { key: string; args: Record<string, string> };

export type SocialPushData = {
  kind: typeof SOCIAL_PUSH_KIND;
  conversationId: string;
  seq: number;
  /** The push title and body as catalog keys; `body: null` means the body is the message text as given. */
  l10n?: { title: SocialPushText; body: SocialPushText | null };
};

export const SOCIAL_FRIEND_PUSH_KIND = "social-friend" as const;

/** A friend request received, or one of the viewer's requests accepted; a tap opens the Friends page. */
export type SocialFriendPushData = {
  kind: typeof SOCIAL_FRIEND_PUSH_KIND;
  event: "request" | "accepted";
  personId: string;
  l10n: { title: SocialPushText; body: SocialPushText };
};

export const SOCIAL_INVITE_PATH_PREFIX = "/i/";

export const socialMessagePreviewText = (message: Pick<SocialMessage, "text" | "attachments" | "deleted">): string => {
  if (message.deleted) return "";
  const text = message.text.replace(/\s+/gu, " ").trim();
  if (text) return text.length > 140 ? `${text.slice(0, 139)}…` : text;
  const count = message.attachments.length;
  if (count === 0) return "";
  const first = message.attachments[0]!;
  if (count === 1) return first.contentType.startsWith("image/") ? "Photo" : first.name;
  return `${count} attachments`;
};