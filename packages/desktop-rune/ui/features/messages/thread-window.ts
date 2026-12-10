import { useCallback, useMemo, useRef, useState } from "react";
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

/** One conversation's loaded messages: older pages joined to the live newest ones, or a window around a jumped-to message. */
export function useThreadWindow(conversationId: string): ThreadWindow | undefined {
  const thread = useSocialThread(conversationId);
  const [older, setOlder] = useState<{ messages: SocialMessage[]; people: Record<string, SocialPerson>; hasOlder: boolean | null }>({ messages: [], people: {}, hasOlder: null });
  const [around, setAround] = useState<Around | null>(null);
  const busy = useRef({ older: false, newer: false });
  const stateRef = useRef({ thread, older, around });
  stateRef.current = { thread, older, around };

  const liveMessages = useMemo(() => {
    if (!thread) return [];
    const first = thread.messages[0]?.seq ?? Number.POSITIVE_INFINITY;
    return [...older.messages.filter((m) => m.seq < first), ...thread.messages];
  }, [thread, older.messages]);

  const loadOlder = useCallback(async () => {
    const { thread: th, older: o, around: a } = stateRef.current;
    if (!th || busy.current.older) return;
    const first = a ? a.messages[0]?.seq : (o.messages[0]?.seq ?? th.messages[0]?.seq);
    const more = a ? a.hasOlder : (o.hasOlder ?? th.hasOlder);
    if (!more || first === undefined) return;
    busy.current.older = true;
    try {
      const page = await socialCall("social.history", { conversationId, beforeSeq: first, limit: PAGE });
      if (a) setAround((cur) => (cur ? { ...cur, messages: merge(cur.messages, page.messages), people: { ...page.people, ...cur.people }, hasOlder: page.hasOlder } : cur));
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
      setOlder({ messages: a.messages, people: a.people, hasOlder: a.hasOlder });
      setAround(null);
      return;
    }
    busy.current.newer = true;
    try {
      const page = await socialCall("social.history", { conversationId, afterSeq: last, limit: PAGE });
      const messages = merge(a.messages, page.messages);
      const end = messages[messages.length - 1]?.seq ?? last;
      if (!page.hasNewer || (liveFirst !== undefined && end >= liveFirst - 1)) {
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
        if (!page.messages.some((m) => m.seq === seq)) return false;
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
    setAround(null);
    setOlder({ messages: [], people: {}, hasOlder: null });
  }, []);

  return useMemo(() => {
    if (!thread) return undefined;
    const people = around ? { ...around.people, ...thread.people } : { ...older.people, ...thread.people };
    return {
      thread,
      messages: around ? around.messages : liveMessages,
      people,
      hasOlder: around ? around.hasOlder : (older.hasOlder ?? thread.hasOlder),
      detached: around !== null,
      hasNewer: around !== null,
      loadOlder,
      loadNewer,
      reveal,
      toLatest,
    };
  }, [thread, around, older, liveMessages, loadOlder, loadNewer, reveal, toLatest]);
}