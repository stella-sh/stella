import type { SocialContact, SocialConversation, SocialInbox, SocialPerson } from "@stella/contracts/backend/social";
import { steadyNow } from "@stella/contracts/server-clock";
import { backendClient } from "@/platform/backend/backend-client";
import { messageSoundPreferences, playMessageSound } from "@/features/chat-alerts/message-sound";
import { looksLikeStella } from "../person-name";
import { notificationWords, previewMentions } from "./notification-words";

/** One conversation shows at most one notification this often; what arrives meanwhile is folded into one trailing notification. */
const PER_CONVERSATION_MS = 4_000;
const MIN_SOUND_GAP_MS = 1_500;
const HANDLE_LOOKUP_MS = 4_000;

export type NotifierState = {
  inbox: SocialInbox | undefined;
  friends: SocialContact[] | undefined;
  t: (key: string, params?: Record<string, string>) => string;
  tPlural: (key: string, count: number) => string;
  /** The conversation a person is looking at right now (focused window, uncovered), if any. */
  onScreen: string | null;
};

type Seen = { seq: number; mentioned: boolean };
type Pace = { shownAt: number; timer: ReturnType<typeof setTimeout> | null };

export const allConversations = (inbox: SocialInbox): SocialConversation[] => [...inbox.conversations, ...inbox.communities.flatMap((team) => team.channels)];

/**
 * Decides which arrivals become OS notifications. A message notifies when someone else wrote it, it is still unread, its
 * conversation's notify level (the team's, when the channel follows it) lets it through, and that conversation isn't the
 * one on screen. The first inbox after start or sign-in only sets where "new" begins.
 */
export function createMessagesNotifier(read: () => NotifierState) {
  let seen: { owner: string; byId: Map<string, Seen> } | null = null;
  const pace = new Map<string, Pace>();
  let lastSound = -Infinity;

  const wanted = (c: SocialConversation, meId: string, mentionArrived: boolean): boolean => {
    const last = c.last;
    if (!last || last.system || !last.authorId || last.authorId === meId || !last.authorName) return false;
    if (c.unread <= 0 || c.lastReadSeq >= last.seq) return false;
    if (c.notify === "none" || (c.notify === "mentions" && !mentionArrived)) return false;
    return read().onScreen !== c.id;
  };

  const show = async (conversationId: string) => {
    const { inbox, friends, t, tPlural } = read();
    const me = inbox?.me;
    const conversation = inbox ? allConversations(inbox).find((c) => c.id === conversationId) : undefined;
    const last = conversation?.last;
    if (!inbox || !me || !conversation || !last?.authorId) return;
    if (!wanted(conversation, me.id, conversation.mentioned)) return;
    const contact = friends?.find((c) => c.id === last.authorId);
    const author = conversation.kind === "dm" ? (conversation.peer ?? undefined) : await authorOf(conversation.id, last.authorId, last.authorName, last.authorHandle ?? contact?.handle);
    const team = conversation.communityId ? inbox.communities.find((c) => c.id === conversation.communityId) : undefined;
    const words = notificationWords({ conversation, last, team, contact, author, t, tPlural });
    if (!words || read().onScreen === conversationId) return;
    if (await window.desktop?.system?.isQuiet?.().catch(() => false)) return;
    window.desktop?.system?.showMessagesNotification?.({ conversationId, title: words.title, body: words.body, silent: true });
    const sound = messageSoundPreferences();
    const now = steadyNow();
    if (sound.enabled && now - lastSound >= MIN_SOUND_GAP_MS) {
      lastSound = now;
      void playMessageSound(sound.sound);
    }
  };

  const schedule = (conversationId: string) => {
    const entry = pace.get(conversationId) ?? { shownAt: -Infinity, timer: null };
    pace.set(conversationId, entry);
    if (entry.timer) return;
    const wait = entry.shownAt + PER_CONVERSATION_MS - steadyNow();
    if (wait <= 0) {
      entry.shownAt = steadyNow();
      void show(conversationId);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = null;
      entry.shownAt = steadyNow();
      void show(conversationId);
    }, wait);
  };

  return {
    inboxChanged(inbox: SocialInbox | undefined) {
      const me = inbox?.me;
      if (!inbox || !me) {
        seen = null;
        return;
      }
      const conversations = allConversations(inbox);
      const before = seen?.owner === me.id ? seen.byId : null;
      const byId = new Map<string, Seen>();
      for (const c of conversations) {
        byId.set(c.id, { seq: Math.max(before?.get(c.id)?.seq ?? 0, c.last?.seq ?? 0), mentioned: c.mentioned });
      }
      seen = { owner: me.id, byId };
      if (!before) return;
      for (const c of conversations) {
        const held = before.get(c.id);
        const last = c.last;
        if (!last || last.seq <= (held?.seq ?? 0)) continue;
        const mentionArrived = c.mentioned && (!held?.mentioned || previewMentions(last.text, me.handle));
        if (wanted(c, me.id, mentionArrived)) schedule(c.id);
      }
    },
    dispose() {
      for (const entry of pace.values()) if (entry.timer) clearTimeout(entry.timer);
      pace.clear();
      seen = null;
    },
  };
}

/** The author's handle, looked up only when their name reads like Stella and the handle isn't already known. */
async function authorOf(conversationId: string, authorId: string, name: string, knownHandle: string | undefined): Promise<Pick<SocialPerson, "name" | "handle"> | undefined> {
  if (knownHandle) return { name, handle: knownHandle };
  if (!looksLikeStella(name)) return undefined;
  try {
    const thread = await backendClient.read("social.thread", { conversationId, activity: false }, { timeoutMs: HANDLE_LOOKUP_MS });
    const person = thread.people[authorId];
    return person ? { name: person.name, handle: person.handle } : undefined;
  } catch {
    return undefined;
  }
}