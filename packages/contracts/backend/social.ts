export const SOCIAL_LIMITS = {
  handleMinChars: 3,
  handleMaxChars: 20,
  nameMaxChars: 40,
  bioMaxChars: 160,
  nicknameMaxChars: 40,
  titleMaxChars: 80,
  channelNameMaxChars: 32,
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
export const SOCIAL_CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u;
export const SOCIAL_PERSON_ID_PATTERN = /^p_[a-z2-7]{26}$/u;
export const SOCIAL_CLIENT_ID_PATTERN = /^[\w.:-]{8,80}$/u;

export const normalizeSocialHandle = (value: string): string => value.trim().replace(/^@/u, "").toLowerCase();

export const isSocialHandle = (value: string): boolean => SOCIAL_HANDLE_PATTERN.test(value);

/** A person as other people see them. `id` is a public id, never the account id. */
export type SocialPerson = {
  id: string;
  handle: string;
  name: string;
  avatarUrl: string | null;
};

export type SocialRelation = "self" | "friend" | "outgoing" | "incoming" | "blocked" | "none";

export type SocialRequestPolicy = "everyone" | "shared" | "nobody";

export type SocialProfile = SocialPerson & {
  bio: string;
  requestPolicy: SocialRequestPolicy;
  createdAt: number;
};

export type SocialContact = SocialPerson & {
  relation: SocialRelation;
  /** The viewer's own private name for this person; Stella matches it too. */
  nickname: string | null;
  since: number;
  dmConversationId: string | null;
};

export type SocialConversationKind = "dm" | "group" | "channel";

export type SocialMessagePreview = {
  seq: number;
  at: number;
  authorId: string | null;
  authorName: string;
  text: string;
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
  muted: boolean;
  /** False once the viewer left, was removed or blocked the other person: history stays readable, sending is refused. */
  canSend: boolean;
  sortAt: number;
};

export type SocialRole = "owner" | "admin" | "member";

export type SocialCommunity = {
  id: string;
  name: string;
  iconUrl: string | null;
  memberCount: number;
  role: SocialRole;
  muted: boolean;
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
};

export type SocialAttachment = {
  id: string;
  name: string;
  contentType: string;
  bytes: number;
  width?: number;
  height?: number;
};

export type SocialReaction = { emoji: string; count: number; mine: boolean };

export type SocialSystemEvent =
  | { event: "created"; actorId: string }
  | { event: "joined"; actorId: string }
  | { event: "added"; actorId: string; targetIds: string[] }
  | { event: "left"; actorId: string }
  | { event: "removed"; actorId: string; targetId: string }
  | { event: "renamed"; actorId: string; title: string };

export type SocialMessage = {
  id: string;
  seq: number;
  authorId: string | null;
  /** Set when the author's Stella wrote and sent it for them. */
  via?: "stella";
  text: string;
  attachments: SocialAttachment[];
  replyTo: SocialMessagePreview | null;
  reactions: SocialReaction[];
  mentionsMe: boolean;
  system: SocialSystemEvent | null;
  createdAt: number;
  editedAt: number | null;
  deleted: boolean;
};

/** The newest messages of one conversation, kept live on every device. Older ones come from `social.history`. */
export type SocialThread = {
  conversation: SocialConversation | null;
  messages: SocialMessage[];
  people: Record<string, SocialPerson>;
  hasOlder: boolean;
};

export type SocialMember = SocialPerson & { role: SocialRole; joinedAt: number; relation: SocialRelation };

export type SocialInvite = {
  code: string;
  url: string;
  createdAt: number;
  expiresAt: number | null;
  maxUses: number | null;
  uses: number;
};

export type SocialInvitePreview =
  | { kind: "friend"; person: SocialPerson; relation: SocialRelation }
  | { kind: "community"; community: { id: string; name: string; iconUrl: string | null; memberCount: number }; joined: boolean };

export const SOCIAL_REPORT_REASONS = ["spam", "harassment", "sexual", "violence", "self_harm", "illegal", "other"] as const;
export type SocialReportReason = (typeof SOCIAL_REPORT_REASONS)[number];

export type SocialReportTarget =
  | { kind: "message"; conversationId: string; seq: number }
  | { kind: "person"; personId: string }
  | { kind: "community"; communityId: string };

export type SocialSendArgs = {
  conversationId: string;
  /** Made by the sender; a repeat with the same id returns the first result. */
  clientId: string;
  text: string;
  attachmentIds?: string[];
  replyToSeq?: number;
  via?: "stella";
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
    args: { handle?: string; name?: string; bio?: string; requestPolicy?: SocialRequestPolicy; avatarAttachmentId?: string | null };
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
  "social.friendInvite": { args: { rotate?: boolean }; result: SocialInvite };

  "social.openDm": { args: { personId: string }; result: { conversationId: string } };
  "social.createGroup": { args: { title?: string; memberIds: string[] }; result: { conversationId: string } };
  "social.updateGroup": { args: { conversationId: string; title?: string; avatarAttachmentId?: string | null }; result: Ok };
  "social.addMembers": { args: { conversationId: string; memberIds: string[] }; result: Ok };
  "social.removeMember": { args: { conversationId: string; personId: string }; result: Ok };
  "social.leave": { args: { conversationId: string }; result: Ok };
  "social.setMuted": { args: { conversationId?: string; communityId?: string; muted: boolean }; result: Ok };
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
  "social.history": {
    args: { conversationId: string; beforeSeq: number; limit?: number };
    result: { messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean };
  };
  "social.attach": {
    args: { conversationId: string; name: string; contentType: string; bytes: number; width?: number; height?: number };
    result: SocialAttachmentUpload;
  };
  "social.attachDriveFile": { args: { conversationId: string; path: string }; result: SocialAttachment };
  "social.attachmentUrl": { args: { conversationId: string; attachmentId: string }; result: { url: string; expiresAt: number } };

  "social.createCommunity": { args: { name: string }; result: { communityId: string; conversationId: string } };
  "social.updateCommunity": { args: { communityId: string; name?: string; iconAttachmentId?: string | null }; result: Ok };
  "social.deleteCommunity": { args: { communityId: string }; result: Ok };
  "social.leaveCommunity": { args: { communityId: string }; result: Ok };
  "social.createChannel": { args: { communityId: string; name: string }; result: { conversationId: string } };
  "social.renameChannel": { args: { conversationId: string; name: string }; result: Ok };
  "social.deleteChannel": { args: { conversationId: string }; result: Ok };
  "social.setRole": { args: { communityId: string; personId: string; role: Exclude<SocialRole, "owner"> }; result: Ok };
  "social.kick": { args: { communityId: string; personId: string; ban?: boolean }; result: Ok };
  "social.unban": { args: { communityId: string; personId: string }; result: Ok };
  "social.removeMessage": { args: { conversationId: string; seq: number }; result: Ok };
  "social.createInvite": { args: { communityId: string; maxUses?: number; expiresInMs?: number }; result: SocialInvite };
  "social.invites": { args: { communityId: string }; result: { invites: SocialInvite[] } };
  "social.revokeInvite": { args: { communityId: string; code: string }; result: Ok };
  "social.previewInvite": { args: { code: string }; result: SocialInvitePreview };
  "social.acceptInvite": { args: { code: string }; result: SocialInvitePreview & { conversationId?: string } };

  "social.report": {
    args: { target: SocialReportTarget; reason: SocialReportReason; note?: string; block?: boolean };
    result: Ok;
  };

  /** Stella's own tool, run where the account lives so desktop and cloud Stella behave the same. */
  "social.tool": { args: Record<string, unknown>; result: { text: string } };
};

export type SocialViews = {
  "social.inbox": { args: Record<string, never>; result: SocialInbox };
  "social.contacts": { args: Record<string, never>; result: { friends: SocialContact[]; blocked: SocialContact[] } };
  "social.thread": { args: { conversationId: string }; result: SocialThread };
};

export const SOCIAL_PUSH_KIND = "social-message" as const;

export type SocialPushData = {
  kind: typeof SOCIAL_PUSH_KIND;
  conversationId: string;
  seq: number;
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