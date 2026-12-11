/**
 * Stella updating itself on a computer, as the orchestrator learns it: the desktop host records each change it puts
 * into its own checkout (a draft, a published version, another computer's change, an Undo, or a move made outside an
 * update, such as the launcher going back from a version that didn't start) in `<data>/state/stella-updates.json`,
 * and the runtime hands each one to the orchestrator once, with the next message it gets anyway (never a turn of its
 * own): inside that input on this computer, or as a hidden note in the conversation when its turns run elsewhere.
 */

export const STELLA_UPDATES_FILE = "stella-updates.json";
/** Beside it, the runtime's record of the conversations whose turns run elsewhere that were already given a note. */
export const STELLA_UPDATES_NOTED_FILE = "stella-updates-noted.json";
/** An update older than this is no longer news: it is neither kept nor told. */
export const STELLA_UPDATE_NEWS_MS = 7 * 24 * 60 * 60_000;
export const STELLA_UPDATES_KEPT = 20;

export const STELLA_UPDATED_HEADER = "[Stella updated]";

export type StellaUpdateKind = "draft" | "version" | "change" | "undo" | "moved";

/** How it went in: without any restart, by refreshing Stella's runtime (the part tasks run in), or by restarting Stella. */
export type StellaUpdateTook = "in-place" | "runtime" | "relaunch";

export type AppliedStellaUpdate = {
  id: string;
  /** When it went in (wall clock), or for `moved`, when Stella first saw it running. */
  at: number;
  from: string;
  to: string;
  kind: StellaUpdateKind;
  /** Nobody pressed Update for it: an automatic update, or an interface-only draft adding itself. */
  automatic?: true;
  /** The draft's name (`draft/<name>`). */
  draft?: string;
  /** What its commits say: a draft's own commits, or for an Undo, the change it took back. */
  subjects?: string[];
  /** The published version it brings, and that version's release number when it carries one. */
  version?: string;
  release?: number;
  /** The other computer a change was made on. */
  device?: string;
  took?: StellaUpdateTook;
  /** `moved` only: the version the launcher went back from because it did not start. */
  wentBackFrom?: string;
  /**
   * For `took: "runtime"`: whether Stella's runtime already runs the change (`running`) or still runs the code
   * before it until its next restart (`pending`). Left out, the reader judges it by when its own runtime started.
   */
  runtime?: StellaUpdateRuntime;
};

export type StellaUpdateRuntime = "pending" | "running";

export type StellaUpdatesFile = {
  /** The commit Stella last ran here, as the host last recorded it. */
  running?: string;
  updates: AppliedStellaUpdate[];
};

const SHA = /^[0-9a-f]{7,64}$/;
const KINDS: readonly StellaUpdateKind[] = ["draft", "version", "change", "undo", "moved"];
const TOOK: readonly StellaUpdateTook[] = ["in-place", "runtime", "relaunch"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const shortText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() ? value.replace(/[\r\n\x00-\x1f]+/g, " ").trim().slice(0, max) : undefined;

const readUpdate = (value: unknown): AppliedStellaUpdate | null => {
  if (!isRecord(value)) return null;
  const { id, at, from, to, kind } = value;
  if (typeof id !== "string" || !id || id.length > 100) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (typeof from !== "string" || !SHA.test(from) || typeof to !== "string" || !SHA.test(to)) return null;
  if (!KINDS.includes(kind as StellaUpdateKind)) return null;
  const draft = shortText(value.draft, 100);
  const subjects = Array.isArray(value.subjects)
    ? value.subjects.map((subject) => shortText(subject, 300)).filter((subject): subject is string => Boolean(subject)).slice(0, 5)
    : [];
  const version = typeof value.version === "string" && SHA.test(value.version) ? value.version : undefined;
  const release = typeof value.release === "number" && Number.isSafeInteger(value.release) && value.release > 0 ? value.release : undefined;
  const device = shortText(value.device, 96);
  const took = TOOK.includes(value.took as StellaUpdateTook) ? (value.took as StellaUpdateTook) : undefined;
  const wentBackFrom = typeof value.wentBackFrom === "string" && SHA.test(value.wentBackFrom) ? value.wentBackFrom : undefined;
  const runtime = value.runtime === "pending" || value.runtime === "running" ? value.runtime : undefined;
  return {
    id,
    at,
    from,
    to,
    kind: kind as StellaUpdateKind,
    ...(value.automatic === true ? { automatic: true as const } : {}),
    ...(draft ? { draft } : {}),
    ...(subjects.length ? { subjects } : {}),
    ...(version ? { version } : {}),
    ...(release ? { release } : {}),
    ...(device ? { device } : {}),
    ...(took ? { took } : {}),
    ...(wentBackFrom ? { wentBackFrom } : {}),
    ...(runtime ? { runtime } : {}),
  };
};

/** The file as saved, damaged or missing parts left out. */
export const readStellaUpdatesFile = (value: unknown): StellaUpdatesFile => {
  if (!isRecord(value)) return { updates: [] };
  const updates = Array.isArray(value.updates)
    ? value.updates.map(readUpdate).filter((update): update is AppliedStellaUpdate => update !== null)
    : [];
  return {
    ...(typeof value.running === "string" && SHA.test(value.running) ? { running: value.running } : {}),
    updates,
  };
};

/** The updates still news at `now`, oldest first. */
export const newsStellaUpdates = (file: StellaUpdatesFile, now: number): AppliedStellaUpdate[] =>
  file.updates.filter((update) => now - update.at < STELLA_UPDATE_NEWS_MS).sort((a, b) => a.at - b.at);

const short = (sha: string) => sha.slice(0, 12);
const quoted = (texts: readonly string[]) => texts.map((text) => `"${text}"`).join("; ");

const TOOK_TEXT: Record<StellaUpdateTook, string> = {
  "in-place": "It went in without a restart.",
  runtime: "Stella's runtime (where you and your tasks run) was refreshed to take it.",
  relaunch: "Stella restarted to take it.",
};

const RUNTIME_PENDING_TEXT =
  "Its part in Stella's runtime (where you and your tasks run) isn't running yet: the runtime still runs the code from before it until it next restarts.";

/**
 * The note the orchestrator gets: what changed in Stella on `computer`, and when. `highlights` are the release's own
 * notes, when the reader knows them.
 */
export const stellaUpdateNoteText = (
  update: AppliedStellaUpdate,
  computer: { name: string; deviceId?: string },
  highlights?: readonly string[],
): string => {
  const where = computer.deviceId ? `${computer.name} (device_id: ${computer.deviceId})` : computer.name;
  const when = new Date(update.at).toISOString();
  const lines: string[] = [STELLA_UPDATED_HEADER];
  switch (update.kind) {
    case "draft":
      lines.push(
        `Stella on ${where} was updated at ${when}: the draft "${update.draft ?? short(update.to)}" went in${update.automatic ? " by itself (an interface-only change)" : ""}.`,
        ...(update.subjects?.length ? [`What it changed: ${quoted(update.subjects)}.`] : []),
      );
      break;
    case "version": {
      const version = update.release ? `release #${update.release}` : `the published version ${short(update.version ?? update.to)}`;
      lines.push(
        `Stella on ${where} was updated at ${when} to ${version}${update.automatic ? ", automatically" : ""}.`,
        ...(highlights?.length ? [`What it brought: ${highlights.join(" ")}`] : []),
      );
      break;
    }
    case "change":
      lines.push(
        `Stella on ${where} was updated at ${when} with a change made on ${update.device ?? "another of the user's computers"}${update.subjects?.length ? `: ${quoted(update.subjects)}` : ""}.`,
      );
      break;
    case "undo":
      lines.push(
        `Stella on ${where} was changed at ${when}: Undo took back ${update.subjects?.length ? quoted(update.subjects) : `the change ${short(update.from)}`}.`,
      );
      break;
    case "moved":
      lines.push(
        update.wentBackFrom
          ? `Stella on ${where} went back to its earlier version ${short(update.to)} (seen at ${when}): the version it had taken, ${short(update.wentBackFrom)}, did not start.`
          : `Stella on ${where} runs ${short(update.to)} since ${when} (it ran ${short(update.from)}): it was moved outside an update.`,
      );
      break;
  }
  if (update.took === "runtime" && update.runtime === "pending") lines.push(RUNTIME_PENDING_TEXT);
  else if (update.took && update.kind !== "moved") lines.push(TOOK_TEXT[update.took]);
  return lines.join("\n");
};

/** Whether `text` already carries the note for `update` (any computer's wording of it carries its header and time). */
export const carriesStellaUpdateNote = (text: string, update: AppliedStellaUpdate): boolean =>
  text.includes(STELLA_UPDATED_HEADER) && text.includes(new Date(update.at).toISOString());