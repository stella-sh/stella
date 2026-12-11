import type { SocialInbox, SocialPerson } from "@stella/contracts/backend/social";
import { openExternalUrl } from "@/platform/desktop/open-external";

/** Where Messages hands a person, an invite link or a moderation action to the screens that own them. */
type MessagesLinks = {
  openPerson: (person: SocialPerson, anchorId?: string) => void;
  openInvite: (codeOrUrl: string) => void;
  canModerate: (inbox: SocialInbox | undefined, conversationId: string) => boolean;
  removeMessage: (conversationId: string, seq: number) => void;
  /** Team and group screens: create, settings, browse channels, members, new group. */
  teamAdmin: (target: { kind: string; communityId?: string; conversationId?: string }) => void;
};

export const messagesLinks: MessagesLinks = {
  openPerson: () => {},
  openInvite: (url) => openExternalUrl(url),
  canModerate: (inbox, conversationId) => {
    const conversation = inbox?.conversations.find((c) => c.id === conversationId) ?? inbox?.communities.flatMap((c) => c.channels).find((c) => c.id === conversationId);
    const team = conversation?.communityId ? inbox?.communities.find((c) => c.id === conversation.communityId) : undefined;
    return team?.role === "owner" || team?.role === "admin";
  },
  removeMessage: () => {},
  teamAdmin: () => {},
};

export const provideMessagesLinks = (links: Partial<MessagesLinks>) => Object.assign(messagesLinks, links);
/** Who may pin, as the backend allows it: anyone in a direct conversation or group, only owners and admins in a Team channel. */
export function canPin(inbox: SocialInbox | undefined, conversationId: string): boolean {
  const inTeam = inbox?.communities.some((c) => c.channels.some((ch) => ch.id === conversationId)) ?? false;
  return !inTeam || messagesLinks.canModerate(inbox, conversationId);
}
