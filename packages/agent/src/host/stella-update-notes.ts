import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Conversation, Cursor } from "@earendil-works/pi-durable";
import {
  carriesStellaUpdateNote,
  newsStellaUpdates,
  readStellaUpdatesFile,
  STELLA_UPDATES_FILE,
  stellaUpdateNoteText,
  type AppliedStellaUpdate,
} from "@stella/contracts/stella-updates";

/**
 * The runtime's side of telling the orchestrator that Stella changed (contracts `stella-updates.ts`): reads what the
 * host recorded, and says which updates a conversation hasn't been told yet. Being told is read from the conversation
 * itself (a note in it since the update), so it holds across restarts and needs no record of its own here.
 */
export type StellaUpdateNotes = ReturnType<typeof createStellaUpdateNotes>;

const PAGE = 50;
const MAX_HIGHLIGHTS = 8;
/** How long a note handed to an input counts as on its way into the conversation (an input can wait in the queue for a long turn). */
const GIVING_MS = 30 * 60_000;
/** Past this many entries since an update with no note of it found, it is taken as told: delivery is at the first input after it. */
const SCAN_MAX_ENTRIES = 2_000;

const textsOf = (message: Message): string[] =>
  message.role !== "user"
    ? []
    : typeof message.content === "string"
      ? [message.content]
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));

export const createStellaUpdateNotes = (options: {
  dataDir: string;
  computer: () => { name: string; deviceId?: string };
  report(error: unknown): void;
}) => {
  const file = path.join(options.dataDir, "state", STELLA_UPDATES_FILE);
  let read: { signature: string; updates: AppliedStellaUpdate[] } | undefined;
  /** Per conversation: updates it was seen to have been told (or that came before it began), never asked again. */
  const settled = new WeakMap<Conversation, Set<string>>();
  /** Per conversation: notes just handed to an input not yet in it, so a second input at the same moment skips them. */
  const giving = new WeakMap<Conversation, Map<string, number>>();

  /** The updates still news, oldest first. Cheap when nothing changed: one stat. */
  const news = async (): Promise<AppliedStellaUpdate[]> => {
    let signature: string;
    try {
      const info = await stat(file);
      signature = `${info.mtimeMs}:${info.size}`;
    } catch {
      read = undefined;
      return [];
    }
    if (read?.signature !== signature) {
      try {
        read = { signature, updates: readStellaUpdatesFile(JSON.parse(await readFile(file, "utf8"))).updates };
      } catch (error) {
        options.report(error);
        read = { signature, updates: [] };
      }
    }
    return newsStellaUpdates({ updates: read.updates }, Date.now());
  };

  const releaseHighlights = async (release: number | undefined): Promise<string[] | undefined> => {
    if (!release) return undefined;
    try {
      const { stellaReleases } = await import("@stella/contracts/stella-releases");
      const entry = stellaReleases.find((candidate) => candidate.release === release);
      return entry?.highlights
        ?.map((note) => (typeof note === "string" ? note : `${note.product}: ${note.text}`))
        .slice(0, MAX_HIGHLIGHTS);
    } catch {
      return undefined;
    }
  };

  /**
   * A change to the runtime the host hasn't said is running yet: this runtime runs it only if it started after the
   * change went in (the host marks a change swapped in without a restart itself).
   */
  const withRuntime = (update: AppliedStellaUpdate): AppliedStellaUpdate =>
    update.took !== "runtime" || update.runtime
      ? update
      : { ...update, runtime: performance.timeOrigin > update.at ? "running" : "pending" };

  const noteText = async (update: AppliedStellaUpdate): Promise<string> =>
    stellaUpdateNoteText(
      withRuntime(update),
      options.computer(),
      update.kind === "version" ? await releaseHighlights(update.release) : undefined,
    );

  /** When the conversation's first message was written, as this computer holds it. */
  const firstAt = async (root: Conversation, context: Context): Promise<number | undefined> => {
    const page = await root.entries({ order: "ascending" }, 1, undefined, context);
    return page.items[0]?.model?.[0]?.timestamp;
  };

  /**
   * Which of `open` `root` was told (a note of it since it went in), and which came before anything in it. Reads back
   * from the newest entry until each is settled, at most SCAN_MAX_ENTRIES (past that, taken as told).
   */
  const scan = async (root: Conversation, open: readonly AppliedStellaUpdate[], context: Context) => {
    const told = new Set<string>();
    const before = new Set<string>();
    const first = await firstAt(root, context);
    const after = new Set(open.filter((update) => first === undefined || first >= update.at).map((update) => update.id));
    const pending = open.filter((update) => !after.has(update.id));
    const done = () => pending.every((update) => before.has(update.id) || told.has(update.id));
    let cursor: Cursor | undefined;
    let seen = 0;
    scan: while (pending.length > 0 && !done()) {
      const page = await root.entries({}, PAGE, cursor, context);
      for (const entry of page.items) {
        seen += 1;
        for (const message of entry.model ?? []) {
          for (const update of pending) {
            if (before.has(update.id) || told.has(update.id)) continue;
            if (message.timestamp < update.at) before.add(update.id);
            else if (textsOf(message).some((text) => carriesStellaUpdateNote(text, update))) told.add(update.id);
          }
          if (done()) break scan;
        }
      }
      cursor = page.next;
      if (cursor === undefined) break;
      if (seen >= SCAN_MAX_ENTRIES) {
        for (const update of pending) if (!before.has(update.id)) told.add(update.id);
        break;
      }
    }
    return { told, before, after };
  };

  /**
   * The updates `root` hasn't been told yet, for an input it takes now: newer than its first message (a conversation
   * begun after an update starts from a Stella that already has it) and with no note of them in it since.
   */
  const untold = async (root: Conversation, updates: readonly AppliedStellaUpdate[], context: Context): Promise<AppliedStellaUpdate[]> => {
    const known = settled.get(root) ?? new Set<string>();
    settled.set(root, known);
    const given = giving.get(root);
    const open = updates.filter((update) => {
      if (known.has(update.id)) return false;
      const at = given?.get(update.id);
      return at === undefined || performance.now() - at > GIVING_MS;
    });
    if (open.length === 0) return [];
    const { told, before, after } = await scan(root, open, context);
    for (const id of [...told, ...after]) known.add(id);
    return open.filter((update) => before.has(update.id) && !told.has(update.id));
  };
  /** One at a time per conversation: two inputs at once never both take the same note. */
  const lanes = new WeakMap<Conversation, Promise<unknown>>();
  const inLane = <T>(root: Conversation, work: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(root) ?? Promise.resolve()).then(work, work);
    lanes.set(root, next.catch(() => undefined));
    return next;
  };

  return {
    news,
    noteText,
    /**
     * For a conversation whose turns run elsewhere, as this computer holds its copy: the updates it was told
     * (`told`), and those it should be told now (`due`: something in it is older, and no note of them is in it or on
     * its way from an input here). Anything else (it seems to begin after them, perhaps only a partial copy) is left
     * for a later look.
     */
    async elsewhere(root: Conversation, updates: readonly AppliedStellaUpdate[], context: Context) {
      return await inLane(root, async () => {
        const given = giving.get(root);
        const { told, before } = await scan(root, updates, context);
        return {
          told: updates.filter((update) => told.has(update.id)),
          due: updates.filter((update) => before.has(update.id) && !told.has(update.id) && !given?.has(update.id)),
        };
      });
    },
    /** The notes `root` gets with the input it takes now (each update once). */
    async forInput(root: Conversation, context: Context): Promise<string[]> {
      const updates = await news();
      if (updates.length === 0) return [];
      const due = await inLane(root, async () => {
        const found = await untold(root, updates, context);
        const given = giving.get(root) ?? new Map<string, number>();
        giving.set(root, given);
        for (const update of found) given.set(update.id, performance.now());
        return found;
      });
      return await Promise.all(due.map(noteText));
    },
  };
};