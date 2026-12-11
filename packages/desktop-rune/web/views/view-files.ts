// Files and sounds for Stella Views in the browser: the file input for `stella.pickFile` /
// `pickFiles` (image previews drawn on a canvas, upright by EXIF), `file.read`, downloads for
// `saveFile`, `keepFile` / `removeFile` in the user's Drive, and `stella.sound` through WebAudio.
import type { ViewCapabilities } from "@stella/views/session";
import {
  HeldFiles,
  VIEW_FILE_LIMITS,
  base64Size,
  base64ToBytes,
  extensionForType,
  fileContentOf,
  fileTypeOf,
  isImageType,
  isTextType,
  keepInDrive,
  pickOptionsOf,
  previewSize,
  removeKeptFile,
  type PickedFileReply,
  type ViewDriveClient,
} from "@stella/views/picked-files";
import { SOUND_SAMPLE_RATE, soundGate, soundLength, soundSamples, soundVoices } from "@stella/views/sound";

const string = (v: unknown) => (typeof v === "string" ? v : String(v ?? ""));

function pick(accept: string[], multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    if (accept.length) input.accept = accept.join(",");
    input.style.display = "none";
    let settled = false;
    const done = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.onchange = () => done(input.files ? [...input.files] : []);
    input.addEventListener("cancel", () => done([]));
    document.body.appendChild(input);
    input.click();
  });
}

const blobDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("The file couldn't be read"));
    reader.readAsDataURL(blob);
  });

const blobBase64 = async (blob: Blob): Promise<string> => {
  const url = await blobDataUrl(blob);
  return url.slice(url.indexOf(",") + 1);
};

/** An image drawn at most `longEdge` on its long side; null when the browser can't decode it (HEIC outside Safari). */
async function shrink(blob: Blob, type: string, longEdge: number, quality: number): Promise<{ blob: Blob; type: string; width: number; height: number; fullWidth: number; fullHeight: number } | null> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    return null;
  }
  try {
    const fullWidth = bitmap.width;
    const fullHeight = bitmap.height;
    // PNG and GIF carry no EXIF turn: small ones pass as they are (keeping transparency and animation).
    if ((type === "image/png" || type === "image/gif") && blob.size <= 320 * 1024 && Math.max(fullWidth, fullHeight) <= longEdge) {
      return { blob, type, width: fullWidth, height: fullHeight, fullWidth, fullHeight };
    }
    const { width, height } = previewSize(fullWidth, fullHeight, longEdge);
    const alpha = type === "image/png" || type === "image/gif" || type === "image/webp";
    const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height) : Object.assign(document.createElement("canvas"), { width, height });
    const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (!alpha) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    const encode = (as: string) =>
      canvas instanceof HTMLCanvasElement
        ? new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), as, quality))
        : canvas.convertToBlob({ type: as, quality });
    let out = await encode(alpha ? "image/png" : "image/jpeg");
    // A big see-through image is better small than see-through.
    if (alpha && out.size > 480 * 1024) {
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
      out = await encode("image/jpeg");
    }
    return { blob: out, type: out.type || "image/jpeg", width, height, fullWidth, fullHeight };
  } finally {
    bitmap.close();
  }
}

const withExtension = (name: string, type: string): string => {
  const ext = extensionForType(type);
  if (!ext) return name;
  const dot = name.lastIndexOf(".");
  const current = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (current === ext || (ext === "jpg" && current === "jpeg")) return name;
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
};

/** The files views hold in this page (picked, opened from a folder, recorded), by view: what `$file` handles name. */
export type BrowserFileStore = ReturnType<typeof browserFileStore>;

export function browserFileStore() {
  const held = new HeldFiles<File>();

  const describe = async (file: File, viewId: string, imageSize: number): Promise<PickedFileReply> => {
    const type = fileTypeOf(file.name, file.type);
    const reply: PickedFileReply = { id: held.hold(viewId, file), name: file.name, type, size: file.size, lastModified: file.lastModified };
    if (isTextType(type)) reply.text = await file.slice(0, VIEW_FILE_LIMITS.textBytes).text();
    else if (!type && file.size <= 1024 * 1024) {
      const text = await file.text();
      if (!text.includes("\u0000")) reply.text = text;
    }
    if (isImageType(type)) {
      const preview = await shrink(file, type, imageSize, VIEW_FILE_LIMITS.imageQuality);
      if (preview) {
        reply.width = preview.fullWidth;
        reply.height = preview.fullHeight;
        reply.dataUrl = await blobDataUrl(preview.blob);
      }
    }
    return reply;
  };

  /** What `saveFile` / `keepFile` were given, as a Blob. */
  const blobOf = (raw: unknown, name: string, typeHint: unknown, viewId: string): { blob: Blob; type: string; name?: string } => {
    const content = fileContentOf(raw, name, typeHint);
    if (content.kind === "text") return { blob: new Blob([content.text], { type: content.type }), type: content.type };
    if (content.kind === "bytes") {
      if (base64Size(content.base64) > VIEW_FILE_LIMITS.readBytes) throw new Error(`Files from a view can be up to ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB`);
      return { blob: new Blob([base64ToBytes(content.base64) as Uint8Array<ArrayBuffer>], { type: content.type }), type: content.type };
    }
    const file = held.get(viewId, content.id);
    const type = content.type ?? fileTypeOf(file.name, file.type);
    return { blob: file, type, name: file.name };
  };
  return { held, describe, blobOf };
}

export function browserFileCapabilities(drive: () => ViewDriveClient | null, store: BrowserFileStore = browserFileStore()): ViewCapabilities {
  const { held, describe, blobOf } = store;

  return {
    pickFile: async ([options, many], context) => {
      const opts = pickOptionsOf(options, many === true);
      const files = (await pick(opts.accept.patterns, opts.multiple)).slice(0, opts.multiple ? opts.max : 1);
      const replies = await Promise.all(files.map((f) => describe(f, context.viewId, opts.imageSize)));
      return opts.multiple ? replies : (replies[0] ?? null);
    },
    "file.read": async ([id], context) => {
      const file = held.get(context.viewId, id);
      if (file.size > VIEW_FILE_LIMITS.readBytes) throw new Error(`${file.name} is bigger than ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB, too big to read in a view`);
      return await blobBase64(file);
    },
    saveFile: async ([name, content, options], context) => {
      const fileName = string(name).split(/[\\/]/u).pop() || "download";
      const { blob } = blobOf(content, fileName, (options as { type?: unknown } | undefined)?.type, context.viewId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      // A download has no path the view could use; its name is what the user sees.
      return fileName;
    },
    keepFile: async ([content, options], context) => {
      const o = (options ?? {}) as { name?: unknown; imageSize?: unknown; type?: unknown };
      const asked = string(o.name).trim();
      const given = blobOf(content, asked || "file", o.type, context.viewId);
      let name = asked || given.name || `file.${extensionForType(given.type) || "bin"}`;
      let body: Blob = given.blob;
      let type = given.type || fileTypeOf(name);
      let width: number | undefined;
      let height: number | undefined;
      const size = Number(o.imageSize);
      if (isImageType(type) && Number.isFinite(size) && size > 0) {
        const shrunk = await shrink(body, type, Math.round(Math.min(VIEW_FILE_LIMITS.maxImageSize * 2, Math.max(VIEW_FILE_LIMITS.minImageSize, size))), 0.86);
        if (shrunk) {
          body = shrunk.blob;
          type = shrunk.type;
          width = shrunk.width;
          height = shrunk.height;
          name = withExtension(name, type);
        }
      }
      return await keepInDrive(drive(), { viewTitle: context.title, name, type, body, ...(width ? { width } : {}), ...(height ? { height } : {}) });
    },
    removeFile: async ([src]) => {
      await removeKeptFile(drive(), src);
    },
    "sound.play": browserSound(),
  };
}

/** `stella.sound.play` through one shared AudioContext (made on first use, so pages without sound make none). */
function browserSound(): NonNullable<ViewCapabilities["sound.play"]> {
  const gate = soundGate();
  let context: AudioContext | null = null;
  return async ([sound, options], call) => {
    try {
      const { voices, volume } = soundVoices(sound, options);
      if (!voices.length || typeof AudioContext !== "function") return;
      if (!gate.take(call.viewId, soundLength(voices))) return;
      context ??= new AudioContext({ latencyHint: "interactive" });
      // Browsers start audio only once the page has been interacted with; until then it stays quiet.
      if (context.state === "suspended") await Promise.race([context.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 250))]);
      if (context.state !== "running") return;
      const samples = soundSamples(voices, volume, SOUND_SAMPLE_RATE);
      const buffer = context.createBuffer(1, samples.length, SOUND_SAMPLE_RATE);
      buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.start();
    } catch {
      // No sound is never an error for the view.
    }
  };
}
