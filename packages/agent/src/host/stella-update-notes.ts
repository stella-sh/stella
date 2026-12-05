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

export type StellaUpdateNotes = ReturnType<typeof createStellaUpdateNotes>;

const PAGE = 50;
const MAX_HIGHLIGHTS = 8;
const GIVING_MS = 30 * 60_000;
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
  const settled = new WeakMap<Conversation, Set<string>>();
  const giving = new WeakMap<Conversation, Map<string, number>>();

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
        ?.map((note) => (typeof note === "string" ? note : note.product ? `${note.product}: ${note.text}` : note.text))
        .slice(0, MAX_HIGHLIGHTS);
    } catch {
      return undefined;
    }
  };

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

  const firstAt = async (root: Conversation, context: Context): Promise<number | undefined> => {
    const page = await root.entries({ order: "ascending" }, 1, undefined, context);
    return page.items[0]?.model?.[0]?.timestamp;
  };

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
  const lanes = new WeakMap<Conversation, Promise<unknown>>();
  const inLane = <T>(root: Conversation, work: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(root) ?? Promise.resolve()).then(work, work);
    lanes.set(root, next.catch(() => undefined));
    return next;
  };

  return {
    news,
    noteText,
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