import { promises as fs } from "node:fs";
import path from "node:path";

export type Wanted =
  | {
      kind: "version";
      version: string;
      from: { deviceId: string; device: string } | null;
      at: number;
      task?: true;
      auto?: true;
      /** The published tip this computer followed when another computer's request came in. */
      upstream?: string | null;
    }
  | { kind: "draft"; name: string; at: number };

export type Arrived = {
  sha: string;
  /** The published version that arrived, or none for a change from another of the account's computers. */
  version?: string;
  from: string | null;
  /** That change's subject. */
  change?: string;
  at: number;
  revert?: string;
};

/**
 * Update pressed here, owed to the account until it acknowledges, so the other computers get it too. Sent only under
 * `owner` (the signed-in account's subject when it was pressed); an entry without one is never sent.
 */
export type Announce = { version: string; at: number; owner: string };

export type UpdateIntent = {
  wanted: Wanted[];
  arrived: Arrived | null;
  handled: string[];
  /**
   * Versions an automatic update is done with: it went in, went to a merge task, or was refused for good. A temporary
   * failure isn't recorded (it is tried again with backoff). Saved as `autoDone`: the `autoTried` list older desktops
   * saved also held versions that only failed for a while, so it isn't read, and none of those stays blocked.
   */
  autoDone: string[];
  /**
   * The version an automatic update is taking right now, saved before it starts. A try whose outcome its own generation
   * never records (a host swap, which hands over to a new generation; an emergency relaunch after a swap that couldn't
   * be put back; a crash) leaves it here, and the next generation or start settles it by what the checkout holds: in
   * HEAD, it is done; not in HEAD, it was taken back or cut short, and is tried again (see `autoCutShort`).
   */
  autoTaking?: string | null;
  /**
   * A version whose automatic tries were cut short without it staying in, and how many times. Each is tried again,
   * up to a limit, then left for Update: Stella never keeps restarting into a broken update, and a try taken back by
   * something else never strands a version as "done".
   */
  autoCutShort?: { version: string; tries: number } | null;
  /** This computer's copy of the account's automatic-updates switch (its own while signed out). */
  autoUpdate: boolean;
  /**
   * Owed requests, at most one per account (its newest press): each is cleared only by its own account's
   * acknowledgement. Saved as `announces`; the single `announce` slot desktops before it saved is read once, never
   * written, so one account's owed request is never replaced by another's.
   */
  announces: Announce[];
};

const FILE = "stella-update-intent.json";
export const WANTED_MAX_AGE_MS = 24 * 60 * 60_000;
const HANDLED_KEEP = 50;
const AUTO_DONE_KEEP = 20;
const ANNOUNCE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const ANNOUNCE_OWNERS_KEEP = 8;

const isAnnounce = (value: unknown): value is Announce => {
  const entry = value as Partial<Announce> | null;
  return Boolean(
    entry &&
      typeof entry.version === "string" &&
      /^[0-9a-f]{40,64}$/.test(entry.version) &&
      typeof entry.at === "number" &&
      typeof entry.owner === "string" &&
      entry.owner !== "",
  );
};

const readAnnounces = (value: Partial<UpdateIntent> & { announce?: unknown }, now: number) => {
  const byOwner = new Map<string, Announce>();
  const saved = [...(Array.isArray(value.announces) ? value.announces : []), value.announce];
  for (const entry of saved) {
    if (!isAnnounce(entry) || now - entry.at >= ANNOUNCE_MAX_AGE_MS) continue;
    const kept = byOwner.get(entry.owner);
    if (!kept || kept.at < entry.at) byOwner.set(entry.owner, entry);
  }
  return [...byOwner.values()];
};

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

const isWanted = (value: unknown): value is Wanted => {
  const entry = value as Partial<Wanted> | null;
  if (!entry || typeof entry.at !== "number") return false;
  if (entry.kind === "version") return typeof (entry as { version?: unknown }).version === "string";
  return entry.kind === "draft" && typeof (entry as { name?: unknown }).name === "string";
};

export const readIntent = async (commonDir: string): Promise<UpdateIntent> => {
  try {
    const value = JSON.parse(await fs.readFile(path.join(commonDir, FILE), "utf8")) as Partial<UpdateIntent>;
    const now = Date.now();
    return {
      wanted: Array.isArray(value.wanted)
        ? value.wanted.filter(isWanted).filter((entry) => now - entry.at < WANTED_MAX_AGE_MS)
        : [],
      arrived:
        value.arrived && typeof value.arrived.sha === "string" && typeof value.arrived.at === "number"
          ? value.arrived
          : null,
      handled: strings(value.handled),
      autoDone: strings(value.autoDone),
      autoTaking: typeof value.autoTaking === "string" && value.autoTaking !== "" ? value.autoTaking : null,
      autoCutShort:
        value.autoCutShort &&
        typeof value.autoCutShort.version === "string" &&
        value.autoCutShort.version !== "" &&
        typeof value.autoCutShort.tries === "number" &&
        value.autoCutShort.tries > 0
          ? { version: value.autoCutShort.version, tries: Math.floor(value.autoCutShort.tries) }
          : null,
      autoUpdate: value.autoUpdate !== false,
      announces: readAnnounces(value, now),
    };
  } catch {
    return { wanted: [], arrived: null, handled: [], autoDone: [], autoUpdate: true, announces: [] };
  }
};

export const writeIntent = async (commonDir: string, intent: UpdateIntent) => {
  const file = path.join(commonDir, FILE);
  const kept: UpdateIntent = {
    ...intent,
    handled: intent.handled.slice(-HANDLED_KEEP),
    autoDone: intent.autoDone.slice(-AUTO_DONE_KEEP),
    announces: [...intent.announces].sort((a, b) => a.at - b.at).slice(-ANNOUNCE_OWNERS_KEEP),
  };
  const staging = `${file}.${process.pid}.tmp`;
  await fs.writeFile(staging, JSON.stringify(kept));
  await fs.rename(staging, file);
};
