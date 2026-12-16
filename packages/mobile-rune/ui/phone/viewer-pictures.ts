// The phone viewer's pictures on disk: a Drive picture the file viewer has shown (or brought over
// for the page beside it) is kept as a file in the app's caches, by whose Drive it is, its path and
// its version, so paging back to it, closing and opening it again, or opening it after a relaunch
// draws it from that file at once with nothing fetched again. The engine reads and decodes the file
// itself at the size the viewer draws it, so its bytes never sit in JS while it shows.
//
// Bounded: the least recently shown go first past `MAX_BYTES` or `MAX_ENTRIES`, and any not shown
// for `MAX_AGE_MS` go at the next write. Kept under the signed-in account (diagnostics' owner tag),
// and gone with its other files (ui/servers/account-files.ts): work that finishes after its account
// has gone keeps nothing and removes what it wrote (device-files-generation).
//
// Until a picture is here, the viewer can draw a copy of the same file the phone already keeps: a
// chat card's (the file itself, per version) or the Files tab's tile picture.
import { setPhoneViewerPictures, type PhonePictureRef } from "../../../desktop-rune/ui/shell/phone";
import { deviceFilesCurrent, deviceFilesGeneration } from "@/features/workspace-display/device-files-generation";
import { diagnosticsOwner } from "../../js/diagnostics";
import { keptChatPicture } from "../../js/chat-evidence";
import { keptDrivePicture } from "./pages/files/thumbnails";
import { largePicturePage, oversizePicture } from "../../js/oversize-picture";

const MAX_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 400;
/** A picture not shown for this long goes. */
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/** A picture larger than this isn't kept (the viewer reads up to 32 MB of a file). */
const MAX_PICTURE_BYTES = 32 * 1024 * 1024;
const SAVE_AFTER_MS = 1_500;
/** A last-shown time is written again only once it is this stale: paging back and forth writes no index. */
const TOUCH_AFTER_MS = 60_000;
const INDEX_VERSION = 1;

const folder = () => `${__native.env.caches}/viewer-pictures`;
const indexPath = () => `${folder()}/index.json`;

type Entry = { file: string; bytes: number; at: number };

let index: Map<string, Entry> | null = null;
/** Files checked on disk this run: the index can outlive a file the system cleared from the caches. */
const checked = new Set<string>();
const inFlight = new Map<string, { started: number; out: string | null; done: Promise<string | null> }>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const entries = (): Map<string, Entry> => {
  if (index) return index;
  index = new Map();
  try {
    const parsed = JSON.parse(__native.readText(indexPath()) ?? "{}") as { version?: number; entries?: [string, Entry][] };
    if (parsed.version === INDEX_VERSION && Array.isArray(parsed.entries)) {
      const now = Date.now();
      for (const [id, entry] of parsed.entries) if (entry && typeof entry.file === "string" && now - entry.at < MAX_AGE_MS) index.set(id, entry);
    }
  } catch {}
  return index;
};

const save = () => {
  saveTimer = null;
  const payload = JSON.stringify({ version: INDEX_VERSION, entries: [...entries()] });
  if (__native.writeFileLater) __native.writeFileLater(indexPath(), payload);
  else __native.writeFile(indexPath(), payload);
};
const saveSoon = () => {
  saveTimer ??= setTimeout(save, SAVE_AFTER_MS);
};

/** Whose the picture is: this server's signed-in account, and the account's Drive or a paired computer's. */
const scopeOf = (ref: PhonePictureRef): string | null => {
  const account = diagnosticsOwner();
  if (!account) return null;
  return `${account}|${ref.owner ? `computer:${ref.owner}` : "drive"}`;
};
const idOf = (scope: string, ref: PhonePictureRef, version: string) => `${scope}|${ref.drivePath}|${version}`;

const hashOf = (value: string): string => {
  const digest = __native.digest("SHA-256", new TextEncoder().encode(value));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += digest[i]!.toString(16).padStart(2, "0");
  return hex;
};

const extensionOf = (path: string): string => {
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/") ? path.slice(dot + 1).toLowerCase() : "img";
};

/** JPEG, PNG, GIF or WebP by their first bytes: what the engine decodes. Anything else (an error page, a HEIC) isn't kept. */
const drawable = (b: Uint8Array): boolean =>
  (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
  (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ||
  (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) ||
  (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50);

const pathOf = (entry: Entry) => `${folder()}/${entry.file}`;

/** The entry's file, if it is still on disk (checked once a run). */
const present = (id: string, entry: Entry): string | null => {
  const path = pathOf(entry);
  if (!checked.has(id)) {
    if (__native.fileSize(path) <= 0) {
      entries().delete(id);
      saveSoon();
      return null;
    }
    checked.add(id);
  }
  return path;
};

const trim = (keep: string) => {
  const all = entries();
  let bytes = 0;
  for (const entry of all.values()) bytes += entry.bytes;
  const now = Date.now();
  // Oldest shown first (insertion order is last-shown order).
  for (const [id, entry] of all) {
    if (id === keep) continue;
    if (bytes <= MAX_BYTES && all.size <= MAX_ENTRIES && now - entry.at < MAX_AGE_MS) continue;
    all.delete(id);
    checked.delete(id);
    bytes -= entry.bytes;
    __native.removeFile(pathOf(entry));
  }
};

const viewerPictures = {
  enabled: (): boolean => Boolean(diagnosticsOwner()),

  peek(ref: PhonePictureRef): string | null {
    const scope = scopeOf(ref);
    if (!scope || !ref.version) return null;
    const id = idOf(scope, ref, ref.version);
    const all = entries();
    const entry = all.get(id);
    if (entry) {
      const path = present(id, entry);
      if (path) {
        const now = Date.now();
        if (now - entry.at > TOUCH_AFTER_MS) {
          entry.at = now;
          all.delete(id);
          all.set(id, entry);
          saveSoon();
        }
        return path;
      }
    }
    // A chat card keeps the same file of the same version: it is the picture itself.
    return keptChatPicture(ref.drivePath, ref.version, ref.owner);
  },

  placeholder(ref: PhonePictureRef): string | null {
    const scope = scopeOf(ref);
    if (!scope) return null;
    // Another version of it this viewer kept, the newest shown first.
    const prefix = `${scope}|${ref.drivePath}|`;
    let found: string | null = null;
    for (const [id, entry] of entries()) if (id.startsWith(prefix)) found = present(id, entry) ?? found;
    return found ?? keptChatPicture(ref.drivePath, null, ref.owner) ?? (ref.owner ? null : keptDrivePicture(ref.drivePath));
  },

  drawnCopy(ref: PhonePictureRef): string | null {
    if (!scopeOf(ref)) return null;
    return keptChatPicture(ref.drivePath, null, ref.owner, true) ?? (ref.owner ? null : keptDrivePicture(ref.drivePath));
  },

  oversize: oversizePicture,
  largePage: largePicturePage,

  fetch(ref: PhonePictureRef, read: () => Promise<{ bytes: Uint8Array; truncated?: boolean }>): Promise<string | null> {
    const scope = scopeOf(ref);
    if (!scope || !ref.version) return Promise.resolve(null);
    const id = idOf(scope, ref, ref.version);
    const known = viewerPictures.peek(ref);
    if (known) return Promise.resolve(known);
    const pending = inFlight.get(id);
    if (pending && deviceFilesCurrent(pending.started)) return pending.done;
    const started = deviceFilesGeneration();
    const job: { started: number; out: string | null; done: Promise<string | null> } = { started, out: null, done: Promise.resolve(null) };
    job.done = (async () => {
      const { bytes, truncated } = await read();
      if (!deviceFilesCurrent(started) || scopeOf(ref) !== scope) return null;
      if (truncated || bytes.byteLength === 0 || bytes.byteLength > MAX_PICTURE_BYTES || !drawable(bytes)) return null;
      const entry: Entry = { file: `${hashOf(`${id}|${started}`)}.${extensionOf(ref.drivePath)}`, bytes: bytes.byteLength, at: Date.now() };
      job.out = pathOf(entry);
      // Written before it is named: the engine reads the file the moment an <image> shows it.
      if (!__native.writeFile(job.out, bytes)) return null;
      if (!deviceFilesCurrent(started)) {
        __native.removeFile(job.out);
        return null;
      }
      const all = entries();
      const was = all.get(id);
      if (was && was.file !== entry.file) __native.removeFile(pathOf(was));
      all.delete(id);
      all.set(id, entry);
      checked.add(id);
      trim(id);
      saveSoon();
      return job.out;
    })().finally(() => {
      if (inFlight.get(id) === job) inFlight.delete(id);
    });
    inFlight.set(id, job);
    return job.done;
  },
};

/** Leaving an account or server (account-files.ts): its pictures go from the phone. */
export const forgetViewerPictures = (): void => {
  inFlight.clear();
  entries().clear();
  checked.clear();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  for (const name of __native.listFiles?.(folder()) ?? []) __native.removeFile(`${folder()}/${name}`);
  save();
};

/** Anything in the folder no entry or work under way names (a write that finished after its account went): gone. */
export const sweepViewerPictures = (): void => {
  const keep = new Set<string>(["index.json"]);
  for (const entry of entries().values()) keep.add(entry.file);
  for (const job of inFlight.values()) if (job.out) keep.add(job.out.slice(job.out.lastIndexOf("/") + 1));
  for (const name of __native.listFiles?.(folder()) ?? []) if (!keep.has(name) && !name.startsWith(".")) __native.removeFile(`${folder()}/${name}`);
};

setPhoneViewerPictures(viewerPictures);