import { useMemo } from "react";
import type { SocialContact, SocialPerson, SocialRelation } from "@stella/contracts/backend/social";
import { messagesNav } from "../messages-nav";
import { socialCall, useSocialContacts, useSocialInbox } from "../social-source";

export type KnownPerson = { relation: SocialRelation; contact: SocialContact | null };

/** How the viewer stands with a person, from their own inbox and contacts. */
export function useRelation(person: SocialPerson | null): KnownPerson {
  const inbox = useSocialInbox();
  const contacts = useSocialContacts();
  return useMemo(() => {
    if (!person) return { relation: "none", contact: null };
    if (inbox?.me?.id === person.id) return { relation: "self", contact: null };
    const blocked = contacts?.blocked.find((c) => c.id === person.id);
    if (blocked) return { relation: "blocked", contact: blocked };
    const friend = contacts?.friends.find((c) => c.id === person.id);
    if (friend) return { relation: "friend", contact: friend };
    const incoming = inbox?.incomingRequests.find((c) => c.id === person.id);
    if (incoming) return { relation: "incoming", contact: incoming };
    const outgoing = inbox?.outgoingRequests.find((c) => c.id === person.id);
    if (outgoing) return { relation: "outgoing", contact: outgoing };
    const passed = (person as Partial<SocialContact>).relation;
    return { relation: passed && passed !== "self" ? passed : "none", contact: null };
  }, [contacts, inbox, person]);
}

/** Opens (or starts) the direct conversation with a person and shows it. */
export async function messagePerson(personId: string, contact: SocialContact | null): Promise<void> {
  const known = contact?.dmConversationId;
  const conversationId = known ?? (await socialCall("social.openDm", { personId })).conversationId;
  messagesNav.select(conversationId);
}

/** A handle suggested from a display name: lowercase letters, numbers and underscores. */
export function handleFromName(name: string): string {
  const ascii = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .replace(/_+/gu, "_");
  const trimmed = ascii.slice(0, 20).replace(/_+$/u, "");
  return trimmed.length >= 3 ? trimmed : "";
}