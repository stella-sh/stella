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
      upstream?: string | null;
    }
  | {
      kind: "draft";
      name: string;
      at: number;
      auto?: true;
    };

export type Arrived = {
  sha: string;
  version?: string;
  from: string | null;
  change?: string;
  at: number;
  revert?: string;
  /** Taking this release relaunched Stella (not a swap in place or a runtime restart); absent on older records. */
  relaunched?: boolean;
};

export type Announce = { version: string; at: number; owner: string };

export type UpdateIntent = {
  wanted: Wanted[];
  arrived: Arrived | null;
  handled: string[];
  autoDone: string[];
  autoTaking?: string | null;
  autoCutShort?: { version: string; tries: number } | null;
  autoUpdate: boolean;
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
