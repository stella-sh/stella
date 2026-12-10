import { useSyncExternalStore } from "react";
import type { SocialCalls, SocialContact, SocialConversation, SocialInbox, SocialMessage, SocialThread } from "@stella/contracts/backend/social";
import { FIXTURE_ME, findConversation, fixturePreview, fixtureStore, patchConversation } from "./social-fixture";

/** The account's Messages inbox, shaped as the backend's `social.inbox` live view. */
export function useSocialInbox(): SocialInbox | undefined {
  return useSyncExternalStore(fixtureStore.subscribe, fixtureStore.inbox);
}

/** Friends and blocked people, as `social.contacts`. */
export function useSocialContacts(): { friends: SocialContact[]; blocked: SocialContact[] } | undefined {
  return useSyncExternalStore(fixtureStore.subscribe, fixtureStore.contacts);
}

/** One conversation's newest messages and the people in them, as `social.thread`. */
export function useSocialThread(conversationId: string | null): SocialThread | undefined {
  return useSyncExternalStore(fixtureStore.subscribe, () => (conversationId ? fixtureStore.thread(conversationId) : undefined));
}

/** Where an attachment can be drawn from (the backend mints a URL per member through `social.attachmentUrl`). */
export function useAttachmentSource(_conversationId: string, attachmentId: string): string {
  return fixtureStore.attachmentPath(attachmentId);
}

type CallName = keyof SocialCalls;

export async function socialCall<K extends CallName>(name: K, args: SocialCalls[K]["args"]): Promise<SocialCalls[K]["result"]> {
  return runFixtureCall(name, args) as SocialCalls[K]["result"];
}

function runFixtureCall(name: CallName, raw: unknown): unknown {
  const args = raw as Record<string, unknown>;
  switch (name) {
    case "social.send": {
      const conversationId = String(args.conversationId);
      let result = { id: "", seq: 0, createdAt: Date.now() };
      fixtureStore.update((s) => {
        const list = s.threads.get(conversationId) ?? [];
        const seq = (list[list.length - 1]?.seq ?? 0) + 1;
        const replyToSeq = typeof args.replyToSeq === "number" ? args.replyToSeq : null;
        const replied = replyToSeq === null ? undefined : list.find((m) => m.seq === replyToSeq);
        const message: SocialMessage = {
          id: `${conversationId}:${seq}`,
          seq,
          authorId: FIXTURE_ME.id,
          text: String(args.text ?? ""),
          attachments: [],
          replyTo: replied ? fixturePreview(replied) : null,
          reactions: [],
          mentionsMe: false,
          pinned: false,
          linkPreview: null,
          system: null,
          createdAt: Date.now(),
          editedAt: null,
          deleted: false,
          ...(args.via === "stella" ? { via: "stella" as const } : {}),
        };
        s.threads.set(conversationId, [...list, message]);
        patchConversation(s, conversationId, (c) => ({ ...c, last: fixturePreview(message), lastReadSeq: seq, unread: 0, mentioned: false, sortAt: message.createdAt }));
        result = { id: message.id, seq, createdAt: message.createdAt };
      });
      return result;
    }
    case "social.markRead": {
      const conversationId = String(args.conversationId);
      const conversation = findConversation(conversationId);
      if (!conversation || (conversation.unread === 0 && !conversation.mentioned)) return { ok: true };
      fixtureStore.update((s) => patchConversation(s, conversationId, (c) => ({ ...c, unread: 0, mentioned: false, lastReadSeq: Number(args.seq) })));
      return { ok: true };
    }
    case "social.react": {
      const conversationId = String(args.conversationId);
      fixtureStore.update((s) => {
        const list = s.threads.get(conversationId) ?? [];
        s.threads.set(
          conversationId,
          list.map((m) => {
            if (m.seq !== args.seq) return m;
            const emoji = String(args.emoji);
            const on = Boolean(args.on);
            const found = m.reactions.find((r) => r.emoji === emoji);
            const reactions = found
              ? m.reactions.map((r) => (r.emoji === emoji ? { ...r, count: r.count + (on && !r.mine ? 1 : !on && r.mine ? -1 : 0), mine: on } : r)).filter((r) => r.count > 0)
              : on
                ? [...m.reactions, { emoji, count: 1, mine: true }]
                : m.reactions;
            return { ...m, reactions };
          }),
        );
      });
      return { ok: true };
    }
    case "social.setNotify": {
      const conversationId = typeof args.conversationId === "string" ? args.conversationId : null;
      const notify = args.notify as SocialConversation["notify"];
      if (conversationId) fixtureStore.update((s) => patchConversation(s, conversationId, (c) => ({ ...c, notify })));
      return { ok: true };
    }
    case "social.respondFriend": {
      const personId = String(args.personId);
      fixtureStore.update((s) => {
        const request = s.inbox.incomingRequests.find((r) => r.id === personId);
        s.inbox = { ...s.inbox, incomingRequests: s.inbox.incomingRequests.filter((r) => r.id !== personId) };
        if (request && args.accept) s.friends = [...s.friends, { ...request, relation: "friend", since: Date.now() }];
      });
      return { relation: args.accept ? "friend" : "none" };
    }
    case "social.lookup": {
      const handle = String(args.handle).replace(/^@/u, "").toLowerCase();
      return handle === "mayachen" ? { id: "p_mayachenabcdefghijklmnopq", handle: "mayachen", name: "Maya Chen", avatarUrl: null, relation: "none", nickname: null, since: 0, dmConversationId: null } : null;
    }
    case "social.friendInvite":
      return { code: "k7Qm2xPa", url: "https://stella.sh/i/k7Qm2xPa", createdAt: Date.now(), expiresAt: null, maxUses: null, uses: 0 };
    default:
      return { ok: true };
  }
}