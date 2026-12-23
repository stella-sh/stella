export const STELLA_UPDATES_FILE = "stella-updates.json";
export const STELLA_UPDATES_NOTED_FILE = "stella-updates-noted.json";
export const STELLA_UPDATE_NEWS_MS = 7 * 24 * 60 * 60_000;
export const STELLA_UPDATES_KEPT = 20;

export const STELLA_UPDATED_HEADER = "[Stella updated]";

export type StellaUpdateKind = "draft" | "version" | "change" | "undo" | "moved";

export type StellaUpdateTook = "in-place" | "runtime" | "relaunch";

export type AppliedStellaUpdate = {
  id: string;
  at: number;
  from: string;
  to: string;
  kind: StellaUpdateKind;
  automatic?: true;
  draft?: string;
  subjects?: string[];
  version?: string;
  release?: number;
  device?: string;
  took?: StellaUpdateTook;
  wentBackFrom?: string;
  /** Why the person has to hear of it: what runs instead has their own changes in it, or doesn't. */
  withOwnChanges?: true;
  withoutOwnChanges?: true;
  runtime?: StellaUpdateRuntime;
};

export type StellaUpdateRuntime = "pending" | "running";

export type StellaUpdatesFile = {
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
    ...(value.withOwnChanges === true ? { withOwnChanges: true as const } : {}),
    ...(value.withoutOwnChanges === true ? { withoutOwnChanges: true as const } : {}),
    ...(runtime ? { runtime } : {}),
  };
};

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
        `Stella on ${where} was updated at ${when}: the draft "${update.draft ?? short(update.to)}" went in${update.automatic ? " by itself" : ""}.`,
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
        update.wentBackFrom && update.withoutOwnChanges
          ? `Stella on ${where} runs the plain release ${short(update.to)} since ${when}: the version with the user's own changes, ${short(update.wentBackFrom)}, did not start. Those changes are not in what runs now, but none are lost: they are in that commit in Stella's checkout. Tell the user, and offer to bring them back.`
          : update.wentBackFrom
          ? `Stella on ${where} went back to its earlier version ${short(update.to)} (seen at ${when}): the version it had taken, ${short(update.wentBackFrom)}, did not start.${update.withOwnChanges ? " The user's own changes are in what runs now. If they ask, tell them the update didn't start together with their changes, and offer to find out why." : ""}`
          : `Stella on ${where} runs ${short(update.to)} since ${when} (it ran ${short(update.from)}): it was moved outside an update.`,
      );
      break;
  }
  if (update.took === "runtime" && update.runtime === "pending") lines.push(RUNTIME_PENDING_TEXT);
  else if (update.took && update.kind !== "moved") lines.push(TOOK_TEXT[update.took]);
  return lines.join("\n");
};

export const carriesStellaUpdateNote = (text: string, update: AppliedStellaUpdate): boolean =>
  text.includes(STELLA_UPDATED_HEADER) && text.includes(new Date(update.at).toISOString());