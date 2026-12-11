import type { SocialInbox, SocialMember } from "@stella/contracts/backend/social";
import { translateNow } from "@/shared/i18n";
import { socialCall } from "../social-source";
import { findInInbox, isTeamAdmin, teamAdmin } from "./team-admin";

const groupOwner = new Map<string, boolean>();
const asking = new Set<string>();

const learnGroupRole = (conversationId: string, meId: string) => {
  const key = `${conversationId}:${meId}`;
  if (groupOwner.has(key) || asking.has(key)) return;
  asking.add(key);
  void socialCall("social.members", { conversationId, limit: 100 })
    .then((page: { members: SocialMember[] }) => groupOwner.set(key, page.members.some((m) => m.id === meId && m.role === "owner")))
    .catch(() => undefined)
    .finally(() => asking.delete(key));
};

/** Forget what we learned about the viewer's role in a group (after it changed hands or they left). */
export const forgetGroupRole = (conversationId: string) => {
  for (const key of groupOwner.keys()) if (key.startsWith(`${conversationId}:`)) groupOwner.delete(key);
};

/**
 * Whether the viewer may remove other people's messages here: a team's owner and admins in its channels, the owner in a group.
 * A group's owner is learned from its member list the first time it is asked, so the answer turns true a moment later.
 */
export function canModerate(inbox: SocialInbox | undefined, conversationId: string): boolean {
  const found = findInInbox(inbox, conversationId);
  if (!found) return false;
  if (found.conversation.kind === "channel") return isTeamAdmin(found.team);
  const meId = inbox?.me?.id;
  if (found.conversation.kind !== "group" || !meId) return false;
  const known = groupOwner.get(`${conversationId}:${meId}`);
  if (known === undefined) learnGroupRole(conversationId, meId);
  return known === true;
}

/** Asks, then removes someone else's message for everyone in the conversation. */
export function removeMessageAsAdmin(conversationId: string, seq: number) {
  teamAdmin.confirm({
    id: "messages-remove-message",
    title: translateNow("messages.team.removeMessage.title"),
    body: translateNow("messages.team.removeMessage.body"),
    confirmLabel: translateNow("messages.team.removeMessage.confirm"),
    run: () => socialCall("social.removeMessage", { conversationId, seq }),
  });
}