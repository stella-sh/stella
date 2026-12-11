import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord, Harness, Tx } from "@earendil-works/pi-durable";

type Tracker = {
  readonly versions: Map<ConversationId, number>;
  readonly kept: Map<string, { version: number; value: unknown }>;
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

export const firstEntryAt = async (harness: Harness, conversationId: ConversationId, context: Context): Promise<number | undefined> => {
  const tracker = trackerOf(harness);
  if (tracker?.firstAt.has(conversationId)) return tracker.firstAt.get(conversationId);
  const first: EntryRecord | undefined = await harness.commit(
    async (tx: Tx) => (await tx.scanEntries({ conversationId, order: "ascending" }, 1)).items[0],
    context,
  );
  const at = (first?.model?.[0] as { timestamp?: number } | undefined)?.timestamp;
  if (tracker && at !== undefined) tracker.firstAt.set(conversationId, at);
  return at;
};
