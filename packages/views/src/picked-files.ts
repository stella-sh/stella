// Files a view picks, saves and keeps (`stella.pickFile`, `pickFiles`, `saveFile`, `keepFile`,
// `removeFile`), shared by every host: what `accept` means, which files read as text, the limits,
// the shapes that cross into the view, and where kept files go in the user's Drive.
import { contentTypeFromName } from "@stella/contracts/attachment-content-type";
import { DRIVE_LINK_SCHEME, driveLinkPath, safeDriveRelativePath } from "@stella/contracts/cloud-world-paths";
import type { BackendClient } from "@stella/contracts/backend/client";
import { VIEW_DRIVE_ROOT, viewDrivePath } from "@stella/contracts/backend/views";
import { putSignedUpload } from "@stella/contracts/request-deadline";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";

export const VIEW_FILE_LIMITS = {
  /** Text files are read up to this much (`file.text`). */
  textBytes: 4 * 1024 * 1024,
  /** `file.bytes()` / `file.base64()`, and bytes a view hands to `saveFile` / `keepFile`. */
  readBytes: 16 * 1024 * 1024,
  /** Biggest file `keepFile` puts in the Drive. */
  keepBytes: 100 * 1024 * 1024,
  /** Files one `pickFiles` returns. */
  maxFiles: 30,
  /** Long edge of an image's `dataUrl`, unless the view asks for another. */
  imageSize: 1024,
  minImageSize: 32,
  maxImageSize: 2048,
  /** JPEG quality of previews (0–1). */
  imageQuality: 0.82,
  /** Picked files a host keeps reachable for `bytes()` and `keepFile`, across its views. */
  heldFiles: 96,
} as const;

/** What crosses into the view for each picked file; the runtime adds `bytes()` and `base64()`. */
export type PickedFileReply = {
  /** The host's handle for `file.read` / `keepFile` while the view runs. */
  id: string;
  name: string;
  type: string;
  size: number;
  path?: string;
  text?: string;
  width?: number;
  height?: number;
  dataUrl?: string;
  lastModified?: number;
};

export type KeptFileReply = { src: string; name: string; type: string; size: number; width?: number; height?: number };

const EXTRA_TYPES: Record<string, string> = {
  tsv: "text/tab-separated-values",
  markdown: "text/markdown",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  ics: "text/calendar",
  vcf: "text/vcard",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/plain",
  tsx: "text/plain",
  jsx: "text/plain",
  py: "text/x-python",
  css: "text/css",
  log: "text/plain",
  ini: "text/plain",
  toml: "application/toml",
  srt: "text/plain",
  vtt: "text/vtt",
  gpx: "application/gpx+xml",
  kml: "application/vnd.google-earth.kml+xml",
  geojson: "application/geo+json",
  tif: "image/tiff",
  tiff: "image/tiff",
  ico: "image/x-icon",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  m4v: "video/mp4",
  xls: "application/vnd.ms-excel",
  doc: "application/msword",
  ppt: "application/vnd.ms-powerpoint",
  rtf: "application/rtf",
  epub: "application/epub+zip",
  gz: "application/gzip",
  tar: "application/x-tar",
};

const extensionOf = (name: string): string => {
  const base = name.split(/[\\/]/u).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
};

/** A file's type from what the device said, else its name ("" when neither tells). */
export function fileTypeOf(name: string, declared?: string | null): string {
  const given = (declared ?? "").split(";")[0]!.trim().toLowerCase();
  if (given && given !== "application/octet-stream") return given;
  const ext = extensionOf(name);
  return contentTypeFromName(name) ?? EXTRA_TYPES[ext] ?? given;
}

const TEXT_TYPES = new Set([
  "application/json", "application/xml", "application/yaml", "application/x-yaml", "application/toml", "application/geo+json",
  "application/gpx+xml", "application/vnd.google-earth.kml+xml", "application/javascript", "application/x-ndjson", "image/svg+xml",
]);

/** Whether a file reads as text (`file.text`): text/*, JSON, XML, YAML, SVG and the like. */
export const isTextType = (type: string): boolean => type.startsWith("text/") || TEXT_TYPES.has(type) || type.endsWith("+json") || type.endsWith("+xml");

/** Raster images a device can decode for a preview. */
export const isImageType = (type: string): boolean => type.startsWith("image/") && type !== "image/svg+xml";

/** Words models write for a kind of file, as the `accept` pattern they mean. */
const ACCEPT_WORDS: Record<string, string> = {
  image: "image/*", images: "image/*", photo: "image/*", photos: "image/*", picture: "image/*", pictures: "image/*",
  video: "video/*", videos: "video/*", audio: "audio/*", sound: "audio/*", music: "audio/*",
  text: "text/*", spreadsheet: ".csv,.tsv,.xlsx,.xls", document: ".pdf,.docx,.doc,.txt,.md,.rtf",
};

export type AcceptSpec = {
  /** Patterns as browsers take them: "image/*", "text/csv", ".csv". Empty: anything. */
  patterns: string[];
  /** Only images (so phones open the photo library). */
  imagesOnly: boolean;
};

/** `accept` as a view gives it: "image/*", ".csv", "csv", "images", or a list or comma-separated string of them. */
export function acceptOf(raw: unknown): AcceptSpec {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const patterns = new Set<string>();
  for (const entry of list) {
    const value = String(entry ?? "").trim().toLowerCase();
    if (!value || value === "*" || value === "*/*") continue;
    const word = ACCEPT_WORDS[value];
    if (word) {
      for (const p of word.split(",")) patterns.add(p);
    } else if (value.includes("/")) patterns.add(value);
    else patterns.add(`.${value.replace(/^\*?\./u, "")}`);
  }
  const all = [...patterns];
  const imagesOnly = all.length > 0 && all.every((p) => p.startsWith("image/") || isImageType(contentTypeFromName(`f${p}`) ?? ""));
  return { patterns: all, imagesOnly };
}

/** Whether a file fits `accept` (desktop dialogs and phones can let others through). */
export function acceptsFile(spec: AcceptSpec, name: string, type: string): boolean {
  if (!spec.patterns.length) return true;
  const ext = `.${extensionOf(name)}`;
  return spec.patterns.some((p) => (p.startsWith(".") ? p === ext : p.endsWith("/*") ? type.startsWith(p.slice(0, -1)) : p === type));
}

/** File-name extensions `accept` stands for (desktop dialog filters); null when it can't say. */
export function acceptExtensions(spec: AcceptSpec): string[] | null {
  if (!spec.patterns.length) return null;
  const out = new Set<string>();
  const wild: Record<string, string[]> = {
    "image/*": ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "avif", "tif", "tiff"],
    "video/*": ["mp4", "mov", "webm", "m4v"],
    "audio/*": ["mp3", "m4a", "wav", "ogg", "flac", "aac"],
    "text/*": ["txt", "md", "csv", "tsv", "html", "htm", "log"],
  };
  const byType = (type: string) => {
    const found: string[] = [];
    for (const ext of [...Object.keys(EXTRA_TYPES), ...wild["image/*"]!, ...wild["video/*"]!, ...wild["audio/*"]!, "txt", "md", "csv", "json", "html", "htm", "pdf", "zip", "docx", "xlsx", "pptx", "svg"]) {
      if (fileTypeOf(`f.${ext}`) === type) found.push(ext);
    }
    return found;
  };
  for (const p of spec.patterns) {
    if (p.startsWith(".")) out.add(p.slice(1));
    else if (wild[p]) for (const ext of wild[p]!) out.add(ext);
    else if (p.endsWith("/*")) return null;
    else {
      const found = byType(p);
      if (!found.length) return null;
      for (const ext of found) out.add(ext);
    }
  }
  return [...out];
}

export type PickOptions = { accept: AcceptSpec; multiple: boolean; max: number; imageSize: number };

/** `pickFile(options)` / `pickFiles(options)` as given → what the host does. */
export function pickOptionsOf(raw: unknown, multiple: boolean): PickOptions {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const size = Number(o.imageSize ?? o.maxImageSize ?? o.previewSize);
  const max = Number(o.max ?? o.limit ?? o.maxFiles);
  return {
    accept: acceptOf(o.accept ?? o.types ?? o.type),
    multiple: multiple || o.multiple === true,
    max: Number.isFinite(max) && max >= 1 ? Math.min(VIEW_FILE_LIMITS.maxFiles, Math.floor(max)) : VIEW_FILE_LIMITS.maxFiles,
    imageSize: Number.isFinite(size) ? Math.round(Math.min(VIEW_FILE_LIMITS.maxImageSize, Math.max(VIEW_FILE_LIMITS.minImageSize, size))) : VIEW_FILE_LIMITS.imageSize,
  };
}

/** The long edge's target for a `w`×`h` image: its size when it is already that small. */
export function previewSize(width: number, height: number, longEdge: number): { width: number; height: number } {
  const scale = Math.min(1, longEdge / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A picked file a host still holds, by view, for `file.read` and `keepFile`. Oldest go first. */
export class HeldFiles<T> {
  private readonly held = new Map<string, T>();
  private next = 0;
  constructor(private readonly limit: number = VIEW_FILE_LIMITS.heldFiles, private readonly dropped?: (value: T) => void) {}
  hold(viewId: string, value: T): string {
    const id = `f${++this.next}${Math.random().toString(36).slice(2, 6)}`;
    this.held.set(`${viewId}\u0000${id}`, value);
    while (this.held.size > this.limit) {
      const [key, old] = this.held.entries().next().value as [string, T];
      this.held.delete(key);
      this.dropped?.(old);
    }
    return id;
  }
  get(viewId: string, id: unknown): T {
    const value = typeof id === "string" ? this.held.get(`${viewId}\u0000${id}`) : undefined;
    if (value === undefined) throw new Error("That file is no longer open: pick it again");
    return value;
  }
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Bytes as base64, without Buffer or btoa (phones). */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    chunk += BASE64[a >> 2]! + BASE64[((a & 3) << 4) | (b >> 4)]! + (i + 1 < bytes.length ? BASE64[((b & 15) << 2) | (c >> 6)]! : "=") + (i + 2 < bytes.length ? BASE64[c & 63]! : "=");
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = "";
    }
  }
  parts.push(chunk);
  return parts.join("");
}

const BASE64_INDEX = (() => {
  const index = new Int16Array(256).fill(-1);
  for (let i = 0; i < BASE64.length; i++) index[BASE64.charCodeAt(i)] = i;
  index["-".charCodeAt(0)] = 62;
  index["_".charCodeAt(0)] = 63;
  return index;
})();

/** Base64 (or base64url) as bytes, skipping whitespace. */
export function base64ToBytes(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let bits = 0;
  let count = 0;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const v = BASE64_INDEX[text.charCodeAt(i) & 255]!;
    if (v < 0) continue;
    bits = (bits << 6) | v;
    count += 6;
    if (count >= 8) {
      count -= 8;
      out[n++] = (bits >> count) & 255;
    }
  }
  return out.subarray(0, n);
}

/** `data:<type>;base64,<data>` → its parts; null for anything else. */
export function dataUrlParts(value: string): { type: string; base64: string } | null {
  const m = /^data:([^;,]*)(;[^,]*)?,/iu.exec(value.slice(0, 256));
  if (!m) return null;
  const body = value.slice(m[0].length);
  if (/;base64/iu.test(m[2] ?? "")) return { type: (m[1] || "application/octet-stream").toLowerCase(), base64: body };
  let text: string;
  try {
    text = decodeURIComponent(body);
  } catch {
    text = body;
  }
  return { type: (m[1] || "text/plain").toLowerCase(), base64: bytesToBase64(new TextEncoder().encode(text)) };
}

/** What a view hands `saveFile` or `keepFile`, as the host gets it. */
export type FileContent =
  | { kind: "text"; text: string; type: string }
  | { kind: "bytes"; base64: string; type: string }
  | { kind: "held"; id: string; type?: string };

/**
 * The content as sent by the runtime: a string (a `data:` URL is its bytes), `{ $bytes: base64 }`
 * for a Uint8Array, `{ $file: id }` for a picked file, any other value as JSON.
 */
export function fileContentOf(raw: unknown, name: string, typeHint?: unknown): FileContent {
  const hinted = typeof typeHint === "string" && typeHint ? typeHint.toLowerCase() : "";
  if (typeof raw === "string") {
    const parts = raw.startsWith("data:") ? dataUrlParts(raw) : null;
    if (parts) return { kind: "bytes", base64: parts.base64, type: hinted || parts.type };
    return { kind: "text", text: raw, type: hinted || fileTypeOf(name) || "text/plain" };
  }
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.$bytes === "string") return { kind: "bytes", base64: o.$bytes, type: hinted || (typeof o.type === "string" && o.type) || fileTypeOf(name) || "application/octet-stream" };
    if (typeof o.$file === "string") return { kind: "held", id: o.$file, ...(hinted ? { type: hinted } : {}) };
  }
  return { kind: "text", text: JSON.stringify(raw ?? null, null, 2), type: hinted || "application/json" };
}

/** Bytes a base64 string stands for, without decoding it. */
export const base64Size = (base64: string): number => {
  const clean = base64.replace(/\s+/gu, "");
  return Math.floor((clean.length * 3) / 4) - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0);
};

/** Where kept files live in the user's Drive. */
export const KEPT_FILE_ROOT = VIEW_DRIVE_ROOT;

const safeSegment = (value: string, fallback: string): string => {
  const cleaned = Array.from(value, (c) => (c.charCodeAt(0) < 0x20 || c === "/" || c === "\\" || c === ":" ? " " : c))
    .join("")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+/u, "")
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
};

/** A new Drive path for a file a view keeps: `Views/<view title>/<name>-<id>.<ext>`. */
export function keptFilePath(viewTitle: string, name: string, type: string): string {
  const base = safeSegment(name.split(/[\\/]/u).pop() ?? "", "file");
  const dot = base.lastIndexOf(".");
  const stem = (dot > 0 ? base.slice(0, dot) : base).slice(0, 60) || "file";
  const ext = dot > 0 ? base.slice(dot + 1) : extensionForType(type);
  const id = Math.random().toString(36).slice(2, 8);
  return `${KEPT_FILE_ROOT}/${safeSegment(viewTitle, "View")}/${stem}-${id}${ext ? `.${ext}` : ""}`;
}

const TYPE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic", "image/svg+xml": "svg",
  "application/pdf": "pdf", "text/plain": "txt", "text/csv": "csv", "application/json": "json", "text/markdown": "md",
  "audio/wav": "wav", "audio/mpeg": "mp3", "video/mp4": "mp4",
};
export const extensionForType = (type: string): string => TYPE_EXTENSIONS[type] ?? "";

/** The `src` a kept file goes by: `stella://drive/<path>`, which `<Image>` shows on the user's devices. */
export const keptFileSrc = (drivePath: string): string => `${DRIVE_LINK_SCHEME}${drivePath.split("/").map(encodeURIComponent).join("/")}`;

/** The Drive path of an Image `src` in the user's Drive (`stella://drive/...`); null for any other src. */
export function driveImagePath(src: string): string | null {
  if (!src.toLowerCase().startsWith(DRIVE_LINK_SCHEME)) return null;
  return driveLinkPath(src);
}

/**
 * Where an audio `src` a view hands `transcribe` points: a file views kept in the user's Drive (`stella://drive/Views/…`)
 * or a public web address. Null for anything else (data: URIs and recordings go as their bytes).
 */
export function audioSourceOf(raw: unknown): { kind: "drive"; path: string } | { kind: "url"; url: URL } | null {
  if (typeof raw !== "string" || raw.startsWith("data:")) return null;
  const linked = driveImagePath(raw);
  if (linked !== null) {
    const path = safeDriveRelativePath(linked) ? viewDrivePath(linked) : null;
    if (!path) throw new Error("transcribe reads Drive files views kept (in Views/), not other Drive files");
    return { kind: "drive", path };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("transcribe takes a recording, a picked file, audio bytes, a kept file's src or an https link");
  return { kind: "url", url };
}

/** The most audio `transcribe` downloads from a link (about 9 hours of 16 kHz WAV, far more as MP3). */
export const TRANSCRIBE_DOWNLOAD_BYTES = 512 * 1024 * 1024;

/** The Drive path `removeFile(src)` may delete: only files views kept. */
export function keptFileDrivePath(src: unknown): string {
  const path = typeof src === "string" ? driveImagePath(src) : null;
  const safe = path && safeDriveRelativePath(path) ? viewDrivePath(path) : null;
  if (!safe) throw new Error("removeFile takes the src keepFile gave");
  return safe;
}

/** The backend calls keeping files needs (every host's signed-in `BackendClient`). */
export type ViewDriveClient = Pick<BackendClient, "call">;

/** Puts bytes in the user's Drive at a new `Views/…` path; what `keepFile` resolves with. */
export async function keepInDrive(
  client: ViewDriveClient | null | undefined,
  file: { viewTitle: string; name: string; type: string; body: Uint8Array | Blob; width?: number; height?: number },
): Promise<KeptFileReply> {
  if (!client) throw new Error("Keeping files needs you signed in to Stella");
  const size = file.body instanceof Uint8Array ? file.body.byteLength : file.body.size;
  if (size > VIEW_FILE_LIMITS.keepBytes) throw new Error(`keepFile takes files up to ${VIEW_FILE_LIMITS.keepBytes / 1024 / 1024} MB`);
  const type = file.type || "application/octet-stream";
  // Each kept file is a new one: a path taken meanwhile means another name, never the other file.
  const done = await uploadDriveFile(
    client,
    { path: keptFilePath(file.viewTitle, file.name, type), sizeBytes: size, contentType: type, finalizeContentType: type, source: "view" },
    async (prepared) => {
      const put = await putSignedUpload({ url: prepared.uploadUrl, body: file.body, contentType: prepared.contentType });
      if (!put.ok) throw new Error(`The upload to your Drive failed (${put.status})`);
    },
    { nextPath: () => keptFilePath(file.viewTitle, file.name, type) },
  );
  const name = done.path.slice(done.path.lastIndexOf("/") + 1);
  return {
    src: keptFileSrc(done.path),
    name,
    type: done.contentType || type,
    size: done.sizeBytes,
    ...(file.width ? { width: file.width } : {}),
    ...(file.height ? { height: file.height } : {}),
  };
}

/** `removeFile(src)`: deletes a kept file from the Drive. */
export async function removeKeptFile(client: ViewDriveClient | null | undefined, src: unknown): Promise<void> {
  const path = keptFileDrivePath(src);
  if (!client) throw new Error("Removing kept files needs you signed in to Stella");
  await client.call("drive.delete", { path });
}

/** Signed Drive URLs for `<Image src="stella://drive/…">`, reused until shortly before they expire. */
export function driveImageUrls(client: () => ViewDriveClient | null | undefined) {
  const cache = new Map<string, { url: string; expiresAt: number } | Promise<string | null>>();
  return {
    peek(path: string): string | null {
      const hit = cache.get(path);
      return hit && !(hit instanceof Promise) && hit.expiresAt - 60_000 > Date.now() ? hit.url : null;
    },
    async resolve(path: string): Promise<string | null> {
      const hit = cache.get(path);
      if (hit instanceof Promise) return hit;
      if (hit && hit.expiresAt - 60_000 > Date.now()) return hit.url;
      const c = client();
      if (!c) return null;
      const pending = c
        .call("drive.fileUrl", { path })
        .then((r) => {
          cache.set(path, { url: r.url, expiresAt: r.expiresAt });
          return r.url;
        })
        .catch(() => {
          cache.delete(path);
          return null;
        });
      cache.set(path, pending);
      return pending;
    },
  };
}
