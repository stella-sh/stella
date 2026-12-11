import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SocialMessage, SocialPerson, SocialThread } from "@stella/contracts/backend/social";
import { socialCall, useSocialThread } from "./social-source";

const PAGE = 50;

type Around = { messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean; hasNewer: boolean };

export type ThreadWindow = {
  thread: SocialThread;
  messages: SocialMessage[];
  people: Record<string, SocialPerson>;
  hasOlder: boolean;
  /** Reading older history away from the live end (after a jump). */
  detached: boolean;
  hasNewer: boolean;
  loadOlder: () => Promise<void>;
  loadNewer: () => Promise<void>;
  /** Makes sure `seq` is loaded; resolves to false when it isn't in the conversation. */
  reveal: (seq: number) => Promise<boolean>;
  toLatest: () => void;
};

const bySeq = (a: SocialMessage, b: SocialMessage) => a.seq - b.seq;

function merge(base: SocialMessage[], extra: SocialMessage[]): SocialMessage[] {
  if (extra.length === 0) return base;
  const seen = new Map(base.map((m) => [m.seq, m]));
  for (const m of extra) if (!seen.has(m.seq)) seen.set(m.seq, m);
  return [...seen.values()].sort(bySeq);
}

const reactionsKey = (m: SocialMessage) => m.reactions.map((r) => `${r.emoji}:${r.count}:${r.mine ? 1 : 0}`).join(",");
/** Whether two copies of one message draw the same, so the older object (and the row built from it) can be kept. */
function sameMessage(a: SocialMessage, b: SocialMessage): boolean {
  return (
    a.id === b.id &&
    a.text === b.text &&
    a.editedAt === b.editedAt &&
    a.deleted === b.deleted &&
    a.pinned === b.pinned &&
    a.mentionsMe === b.mentionsMe &&
    a.attachments.length === b.attachments.length &&
    a.linkPreview?.url === b.linkPreview?.url &&
    a.replyTo?.seq === b.replyTo?.seq &&
    reactionsKey(a) === reactionsKey(b) &&
    JSON.stringify(a.emotes ?? null) === JSON.stringify(b.emotes ?? null)
  );
}
const samePerson = (a: SocialPerson, b: SocialPerson) => JSON.stringify(a) === JSON.stringify(b);

/** The newest copy of every message seen in one conversation, by seq (live values, recently changed ones below the live window, fetched pages), and the loaded list built from it: older pages joined to the live window with no holes. Unchanged messages and people keep their objects, so rows built from them don't re-render. */
function createHeld() {
  const content = new Map<number, SocialMessage>();
  const people = new Map<string, SocialPerson>();
  const slid = new Set<number>();
  let list: SocialMessage[] = [];
  let peopleRecord: Record<string, SocialPerson> = {};
  /**
   * What was shown when the live window jumped past it (more than a window's worth arrived between two snapshots: a
   * sleep, a dropped connection, a burst): read from there on as a window that pages newer, never joined to the new live
   * window across the messages that came between.
   */
  let gap: Around | null = null;
  /** While a gap is open, nothing below the live window it jumped to is joined to it. */
  let floor = Number.NEGATIVE_INFINITY;
  const put = (m: SocialMessage): boolean => {
    const held = content.get(m.seq);
    if (held && sameMessage(held, m)) return false;
    content.set(m.seq, m);
    return true;
  };
  return {
    /** A page just fetched from history is current: its copies replace older ones. */
    page(messages: SocialMessage[]): void {
      for (const m of messages) put(m);
    },
    absorb(live: SocialMessage[], older: SocialMessage[], changed: SocialMessage[] = [], liveHasOlder = false): SocialMessage[] {
      for (const m of older) if (!content.has(m.seq)) content.set(m.seq, m);
      for (const m of changed) if (content.has(m.seq)) put(m);
      for (const m of live) put(m);
      const first = live[0]?.seq ?? Number.POSITIVE_INFINITY;
      const tail = list[list.length - 1]?.seq;
      // The new live window starts after everything shown and has older messages of its own: the ones between may never
      // have reached this window. Everything up to here becomes the gap's window; the live list starts over at `first`.
      if (tail !== undefined && live.length > 0 && first > tail + 1 && liveHasOlder) {
        if (!gap) gap = { messages: list, people: {}, hasOlder: older.length > 0 || slid.size > 0 || list.length > 0, hasNewer: true };
        slid.clear();
        floor = first;
      }
      const below = new Set<number>();
      for (const m of older) if (m.seq < first && m.seq >= floor) below.add(m.seq);
      for (const seq of slid) if (seq < first && seq >= floor) below.add(seq);
      for (const m of live) slid.add(m.seq);
      const next: SocialMessage[] = [];
      for (const seq of [...below].sort((a, b) => a - b)) next.push(content.get(seq)!);
      for (const m of live) next.push(content.get(m.seq) ?? m);
      if (next.length !== list.length || next.some((m, i) => m !== list[i])) list = next;
      return list;
    },
    lowest(): number | undefined {
      return list[0]?.seq;
    },
    /** Back to the live window alone (after reading far back). */
    reset(): void {
      slid.clear();
      gap = null;
      floor = Number.NEGATIVE_INFINITY;
    },
    /** The window a gap left to read, or null. */
    gap(): Around | null {
      return gap;
    },
    /** The gap's messages are loaded (joined to the live window, or replaced by another window): pages below join again. */
    closeGap(): void {
      gap = null;
      floor = Number.NEGATIVE_INFINITY;
    },
    share(m: SocialMessage): SocialMessage {
      return content.get(m.seq) ?? m;
    },
    people(...sources: Record<string, SocialPerson>[]): Record<string, SocialPerson> {
      let dirty = false;
      for (const source of sources) {
        for (const [id, p] of Object.entries(source)) {
          const held = people.get(id);
          if (!held || !samePerson(held, p)) {
            people.set(id, p);
            dirty = true;
          }
        }
      }
      if (dirty || Object.keys(peopleRecord).length !== people.size) peopleRecord = Object.fromEntries(people);
      return peopleRecord;
    },
  };
}
/** One conversation's loaded messages: older pages joined to the live newest ones, or a window around a jumped-to message. */
export function useThreadWindow(conversationId: string): ThreadWindow | undefined {
  const thread = useSocialThread(conversationId);
  const [older, setOlder] = useState<{ messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean | null }>({ messages: [], people: {}, hasOlder: null });
  const [around, setAround] = useState<Around | null>(null);
  const busy = useRef({ older: false, newer: false });
  const stateRef = useRef<{ thread: SocialThread | undefined; older: typeof older; around: Around | null }>({ thread, older, around });
  const heldRef = useRef<{ conversationId: string; held: ReturnType<typeof createHeld> } | null>(null);
  if (heldRef.current?.conversationId !== conversationId) heldRef.current = { conversationId, held: createHeld() };
  const held = heldRef.current.held;

  const liveMessages = useMemo(() => (thread ? held.absorb(thread.messages, older.messages, thread.changed, thread.hasOlder) : []), [held, thread, older.messages]);
  // A gap the live window just jumped over is read as a window of its own (as after a jump), in this same render, so
  // nothing marks the newest message read before the messages between have been shown.
  const gapAround = around ? null : held.gap();
  const shownAround = around ?? gapAround;
  stateRef.current = { thread, older, around: shownAround };

  const loadOlder = useCallback(async () => {
    const { thread: th, older: o, around: a } = stateRef.current;
    if (!th || busy.current.older) return;
    const first = a ? a.messages[0]?.seq : (held.lowest() ?? o.messages[0]?.seq ?? th.messages[0]?.seq);
    const more = a ? a.hasOlder : (o.hasOlder ?? th.hasOlder);
    if (!more || first === undefined) return;
    busy.current.older = true;
    try {
      const page = await socialCall("social.history", { conversationId, beforeSeq: first, limit: PAGE });
      held.page(page.messages);
      if (a) setAround((cur) => {
        const base = cur ?? held.gap();
        return base ? { ...base, messages: merge(base.messages, page.messages), people: { ...page.people, ...base.people }, hasOlder: page.hasOlder } : cur;
      });
      else setOlder((cur) => ({ messages: merge(cur.messages, page.messages), people: { ...page.people, ...cur.people }, hasOlder: page.hasOlder }));
    } catch {
      /* the next scroll to the top tries again */
    } finally {
      busy.current.older = false;
    }
  }, [conversationId]);

  const loadNewer = useCallback(async () => {
    const { thread: th, around: a } = stateRef.current;
    if (!th || !a || busy.current.newer) return;
    const last = a.messages[a.messages.length - 1]?.seq;
    const liveFirst = th.messages[0]?.seq;
    if (last === undefined) return;
    if (!a.hasNewer || (liveFirst !== undefined && last >= liveFirst - 1)) {
      held.closeGap();
      setOlder({ messages: a.messages, people: a.people, hasOlder: a.hasOlder });
      setAround(null);
      return;
    }
    busy.current.newer = true;
    try {
      const page = await socialCall("social.history", { conversationId, afterSeq: last, limit: PAGE });
      held.page(page.messages);
      const messages = merge(a.messages, page.messages);
      const end = messages[messages.length - 1]?.seq ?? last;
      if (!page.hasNewer || (liveFirst !== undefined && end >= liveFirst - 1)) {
        held.closeGap();
        setOlder({ messages, people: { ...page.people, ...a.people }, hasOlder: a.hasOlder });
        setAround(null);
      } else setAround({ messages, people: { ...page.people, ...a.people }, hasOlder: a.hasOlder, hasNewer: page.hasNewer });
    } catch {
      /* the next scroll to the end tries again */
    } finally {
      busy.current.newer = false;
    }
  }, [conversationId]);

  const reveal = useCallback(
    async (seq: number) => {
      const { thread: th, older: o, around: a } = stateRef.current;
      if (!th) return false;
      const loaded = a ? a.messages : [...o.messages, ...th.messages];
      if (loaded.some((m) => m.seq === seq)) return true;
      try {
        const page = await socialCall("social.history", { conversationId, aroundSeq: seq, limit: PAGE });
        held.page(page.messages);
        if (!page.messages.some((m) => m.seq === seq)) return false;
        held.closeGap();
        const liveFirst = th.messages[0]?.seq;
        const end = page.messages[page.messages.length - 1]?.seq ?? 0;
        if (!page.hasNewer || (liveFirst !== undefined && end >= liveFirst - 1)) {
          setOlder({ messages: page.messages, people: page.people, hasOlder: page.hasOlder });
          setAround(null);
        } else setAround({ messages: page.messages, people: page.people, hasOlder: page.hasOlder, hasNewer: page.hasNewer });
        return true;
      } catch {
        return false;
      }
    },
    [conversationId],
  );

  const toLatest = useCallback(() => {
    held.reset();
    setAround(null);
    setOlder({ messages: [], people: {}, hasOlder: null });
  }, [held]);

  // A gap opened: its first page of newer messages comes at once, so there is something below to read on to.
  useEffect(() => {
    if (gapAround) void loadNewer();
  }, [gapAround, loadNewer]);

  const aroundRef = useRef<SocialMessage[]>([]);
  const aroundMessages = useMemo(() => {
    if (!shownAround) return aroundRef.current;
    const next = shownAround.messages.map((m) => held.share(m));
    if (next.length !== aroundRef.current.length || next.some((m, i) => m !== aroundRef.current[i])) aroundRef.current = next;
    return aroundRef.current;
    // thread: live copies and changed ones update the held messages shown here
  }, [held, shownAround, thread]);

  return useMemo(() => {
    if (!thread) return undefined;
    const people = shownAround ? held.people(shownAround.people, thread.people) : held.people(older.people, thread.people);
    return {
      thread,
      messages: shownAround ? aroundMessages : liveMessages,
      people,
      hasOlder: shownAround ? shownAround.hasOlder : (older.hasOlder ?? thread.hasOlder),
      detached: shownAround !== null,
      hasNewer: shownAround !== null,
      loadOlder,
      loadNewer,
      reveal,
      toLatest,
    };
  }, [held, thread, shownAround, aroundMessages, older, liveMessages, loadOlder, loadNewer, reveal, toLatest]);
}