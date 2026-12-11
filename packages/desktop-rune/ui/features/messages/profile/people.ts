import { useEffect, useMemo, useState } from "react";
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

/**
 * Whether the viewer may open a direct conversation with this person (a friend or teammate, no block either way).
 * Read from what the card was opened with or the contact; when neither says, the backend's lookup answers.
 * Null while it is still unknown.
 */
export function useCanMessage(person: SocialPerson, known: KnownPerson): boolean | null {
  const { relation, contact } = known;
  const given = contact?.canMessage ?? (person as { canMessage?: boolean }).canMessage;
  const settled = relation === "self" || relation === "blocked" || relation === "friend" ? relation === "friend" : given;
  const [looked, setLooked] = useState<{ id: string; can: boolean } | null>(null);
  const needLookup = settled === undefined && Boolean(person.handle);
  useEffect(() => {
    if (!needLookup) return;
    let live = true;
    socialCall("social.lookup", { handle: person.handle })
      .then((found) => { if (live) setLooked({ id: person.id, can: found?.id === person.id && found.canMessage === true }); })
      .catch(() => { if (live) setLooked({ id: person.id, can: false }); });
    return () => { live = false; };
  }, [needLookup, person.handle, person.id]);
  if (settled !== undefined) return settled;
  return looked?.id === person.id ? looked.can : null;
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