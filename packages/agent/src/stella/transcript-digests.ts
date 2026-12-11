import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord, Harness, Tx } from "@earendil-works/pi-durable";

/**
 * What a list of agents reads from each agent's transcript, kept until a commit writes to that
 * transcript. The activity board asks for every agent of a chat every 2 s while one runs, and a
 * chat keeps every agent it ever started: reading each transcript's newest 40 entries (tool output
 * included) per ask made the runtime's cost grow with every agent ever started, not with what
 * changed. Commits name the conversations they write, so an agent nothing wrote to since the last
 * ask is answered from memory.
 */
type Tracker = {
  /** Bumped for a conversation by each commit that writes an entry to it or changes its record. */
  readonly versions: Map<ConversationId, number>;
  readonly kept: Map<string, { version: number; value: unknown }>;
  /** Oldest entry's time per conversation: it never changes once it exists. */
  readonly firstAt: Map<ConversationId, number | undefined>;
};

const trackers = new WeakMap<Harness, Tracker | null>();

const trackerOf = (harness: Harness): Tracker | undefined => {
  const known = trackers.get(harness);
  if (known !== undefined) return known ?? undefined;
  const tracker: Tracker = { versions: new Map(), kept: new Map(), firstAt: new Map() };
  const bump = (id: ConversationId) => tracker.versions.set(id, (tracker.versions.get(id) ?? 0) + 1);
  try {
    harness.observeCommits({
      advance: (publication) => {
        for (const change of publication.changes) {
          if (change.type === "entry") bump(change.value.conversationId);
          else if (change.type === "conversation") bump(change.value.id);
        }
      },
      // A closed or failed session reads afresh from then on.
      end: () => {
        trackers.set(harness, null);
      },
    });
  } catch {
    trackers.set(harness, null);
    return undefined;
  }
  trackers.set(harness, tracker);
  return tracker;
};

/**
 * `read` for `conversationId`, or what it gave last time when no commit has written to that
 * conversation since. The version is taken before reading, so a write that lands during the read
 * makes the next ask read again.
 */
export const keptPerTranscript = async <T>(
  harness: Harness,
  conversationId: ConversationId,
  purpose: string,
  read: () => Promise<T>,
): Promise<T> => {
  const tracker = trackerOf(harness);
  if (!tracker) return await read();
  const version = tracker.versions.get(conversationId) ?? 0;
  const key = `${purpose}\0${conversationId}`;
  const kept = tracker.kept.get(key);
  if (kept && kept.version === version) return kept.value as T;
  const value = await read();
  tracker.kept.set(key, { version, value });
  return value;
};

/** When the conversation's oldest entry was written (its message's `timestamp`), read once. */
export const firstEntryAt = async (harness: Harness, conversationId: ConversationId, context: Context): Promise<number | undefined> => {
  const tracker = trackerOf(harness);
  if (tracker?.firstAt.has(conversationId)) return tracker.firstAt.get(conversationId);
  const first: EntryRecord | undefined = await harness.commit(
    async (tx: Tx) => (await tx.scanEntries({ conversationId, order: "ascending" }, 1)).items[0],
    context,
  );
  const at = (first?.model?.[0] as { timestamp?: number } | undefined)?.timestamp;
  // Only a found time is final; an empty transcript gets its first entry later.
  if (tracker && at !== undefined) tracker.firstAt.set(conversationId, at);
  return at;
};
