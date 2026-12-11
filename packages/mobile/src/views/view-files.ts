// Files for Stella Views on the phone: `stella.pickFile` / `pickFiles` (the photo library for
// images, Files otherwise; previews shrunk with expo-image-manipulator where the build has it),
// `file.read`, `saveFile` (text through the native save sheet, anything else through the share
// sheet), `keepFile` / `removeFile` in the user's Drive, and `stella.sound` (a small WAV played
// with expo-audio, silent with the ringer switch).
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import * as Sharing from "expo-sharing";
import { Directory, File, Paths, UploadTask, UploadType } from "expo-file-system";
import type { ViewCapabilities } from "@stella/views/session";
import { uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import {
  HeldFiles,
  VIEW_FILE_LIMITS,
  base64Size,
  extensionForType,
  fileContentOf,
  fileTypeOf,
  isImageType,
  isTextType,
  keptFilePath,
  keptFileSrc,
  pickOptionsOf,
  removeKeptFile,
  type AcceptSpec,
  type KeptFileReply,
  type PickedFileReply,
} from "@stella/views/picked-files";
import { createAudioPlayer } from "expo-audio";
import { soundGate, soundKey, soundLength, soundSamples, soundVoices, soundWav } from "@stella/views/sound";
import { getBackendClient } from "../lib/backend";
import { disposeAudioPlayer } from "../lib/audio-player-disposal";
import { prepareSoundEffectAudioSession } from "../lib/mobile-audio-session";
import { saveViewFile } from "./native-vm";

type Held = { uri: string; name: string; type: string; size: number };

const string = (v: unknown) => (typeof v === "string" ? v : String(v ?? ""));

/** Android reports some types under older names (CSV as text/comma-separated-values), so each lists them all. */
const MIME_BY_EXTENSION: Record<string, string[]> = {
  txt: ["text/plain"],
  md: ["text/markdown", "text/x-markdown"],
  markdown: ["text/markdown", "text/x-markdown"],
  csv: ["text/csv", "text/comma-separated-values"],
  tsv: ["text/tab-separated-values"],
  json: ["application/json"],
  html: ["text/html"],
  htm: ["text/html"],
  xml: ["text/xml", "application/xml"],
  ics: ["text/calendar"],
  vcf: ["text/vcard", "text/x-vcard"],
  svg: ["image/svg+xml"],
  yaml: ["application/yaml", "application/x-yaml", "text/yaml"],
  yml: ["application/yaml", "application/x-yaml", "text/yaml"],
  pdf: ["application/pdf"],
  zip: ["application/zip"],
  docx: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  pptx: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  gif: ["image/gif"],
  webp: ["image/webp"],
  heic: ["image/heic"],
  mp3: ["audio/mpeg"],
  m4a: ["audio/mp4", "audio/x-m4a"],
  wav: ["audio/wav", "audio/x-wav"],
  mp4: ["video/mp4"],
  mov: ["video/quicktime"],
};

/** The document picker's types for `accept`; anything it can't name opens everything. */
const pickerTypes = (spec: AcceptSpec): string[] => {
  if (!spec.patterns.length) return ["*/*"];
  const types = new Set<string>();
  for (const p of spec.patterns) {
    if (p.includes("/")) types.add(p);
    else {
      const mimes = MIME_BY_EXTENSION[p.replace(/^\./u, "")];
      if (!mimes) return ["*/*"];
      for (const mime of mimes) types.add(mime);
    }
  }
  return [...types];
};

/**
 * An image shrunk to `longEdge` (upright), saved in the cache; null when this build or the image can't.
 * Release-only OTA for the 1.0.49 store builds: they don't carry expo-image-manipulator, so the phone
 * previews images as they are (master shrinks them with it).
 */
async function shrinkOnPhone(_uri: string, _type: string, _longEdge: number, _quality: number, _withBase64: boolean): Promise<{ uri: string; base64?: string; type: string; width: number; height: number; fullWidth: number; fullHeight: number } | null> {
  return null;
}

const removeQuietly = (uri: string) => {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // The OS clears the cache anyway.
  }
};

/** Files a view wrote for `keepFile` or the share sheet. */
const scratch = () => {
  const dir = new Directory(Paths.cache, "view-files");
  if (!dir.exists) dir.create({ intermediates: true });
  return dir;
};

const withExtension = (name: string, type: string): string => {
  const ext = extensionForType(type);
  if (!ext) return name;
  const dot = name.lastIndexOf(".");
  const current = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (current === ext || (ext === "jpg" && current === "jpeg")) return name;
  return `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
};

export function phoneFileCapabilities(): ViewCapabilities {
  const held = new HeldFiles<Held>(VIEW_FILE_LIMITS.heldFiles, (file) => removeQuietly(file.uri));

  const describe = async (asset: { uri: string; name: string; type: string; size: number; width?: number; height?: number }, viewId: string, imageSize: number): Promise<PickedFileReply> => {
    const reply: PickedFileReply = { id: held.hold(viewId, asset), name: asset.name, type: asset.type, size: asset.size };
    const file = new File(asset.uri);
    if (isTextType(asset.type) && asset.size <= VIEW_FILE_LIMITS.textBytes) reply.text = await file.text();
    if (isImageType(asset.type)) {
      if (asset.width) reply.width = asset.width;
      if (asset.height) reply.height = asset.height;
      const shrunk = await shrinkOnPhone(asset.uri, asset.type, imageSize, VIEW_FILE_LIMITS.imageQuality, true);
      if (shrunk?.base64) {
        reply.width = shrunk.fullWidth;
        reply.height = shrunk.fullHeight;
        reply.dataUrl = `data:${shrunk.type};base64,${shrunk.base64}`;
        removeQuietly(shrunk.uri);
      } else if (asset.size <= 1.5 * 1024 * 1024 && asset.type !== "image/heic" && asset.type !== "image/heif") {
        reply.dataUrl = `data:${asset.type};base64,${await file.base64()}`;
      }
    }
    return reply;
  };

  /** What `saveFile` / `keepFile` were given, as a file on the phone. */
  const fileOf = async (raw: unknown, name: string, typeHint: unknown, viewId: string): Promise<{ uri: string; type: string; name?: string; scratch: boolean; text?: string }> => {
    const content = fileContentOf(raw, name, typeHint);
    if (content.kind === "held") {
      const file = held.get(viewId, content.id);
      return { uri: file.uri, type: content.type ?? file.type, name: file.name, scratch: false };
    }
    const out = new File(scratch(), `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${(name.split(/[\\/]/u).pop() || "file").replace(/[^\w.-]+/gu, "_")}`);
    if (content.kind === "bytes") {
      if (base64Size(content.base64) > VIEW_FILE_LIMITS.readBytes) throw new Error(`Files from a view can be up to ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB`);
      out.write(content.base64, { encoding: "base64" });
      return { uri: out.uri, type: content.type, scratch: true };
    }
    out.write(content.text);
    return { uri: out.uri, type: content.type, scratch: true, text: content.text };
  };

  return {
    pickFile: async ([options, many], context) => {
      const opts = pickOptionsOf(options, many === true);
      const limit = opts.multiple ? opts.max : 1;
      let assets: { uri: string; name: string; type: string; size: number; width?: number; height?: number }[];
      if (opts.accept.imagesOnly) {
        const result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ["images"],
          allowsMultipleSelection: opts.multiple,
          selectionLimit: limit,
          quality: 1,
          exif: false,
        });
        if (result.canceled) return opts.multiple ? [] : null;
        assets = result.assets.slice(0, limit).map((a, i) => {
          const name = a.fileName || `photo-${i + 1}.${extensionForType(a.mimeType ?? "") || "jpg"}`;
          return { uri: a.uri, name, type: fileTypeOf(name, a.mimeType), size: a.fileSize ?? new File(a.uri).size ?? 0, width: a.width, height: a.height };
        });
      } else {
        const result = await DocumentPicker.getDocumentAsync({ type: pickerTypes(opts.accept), multiple: opts.multiple, copyToCacheDirectory: true });
        if (result.canceled) return opts.multiple ? [] : null;
        assets = result.assets.slice(0, limit).map((a) => ({ uri: a.uri, name: a.name, type: fileTypeOf(a.name, a.mimeType), size: a.size ?? new File(a.uri).size ?? 0 }));
      }
      const replies = await Promise.all(assets.map((a) => describe(a, context.viewId, opts.imageSize)));
      return opts.multiple ? replies : (replies[0] ?? null);
    },
    "file.read": async ([id], context) => {
      const file = held.get(context.viewId, id);
      if (file.size > VIEW_FILE_LIMITS.readBytes) throw new Error(`${file.name} is bigger than ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB, too big to read in a view`);
      return await new File(file.uri).base64();
    },
    saveFile: async ([name, content, options], context) => {
      const fileName = string(name).split(/[\\/]/u).pop() || "file.txt";
      const given = await fileOf(content, fileName, (options as { type?: unknown } | undefined)?.type, context.viewId);
      try {
        // Text goes through the save sheet; anything else (a build's save sheet takes text only) through the share sheet, which saves to Files too.
        if (given.text !== undefined) return await saveViewFile(fileName, given.text);
        if (!(await Sharing.isAvailableAsync())) throw new Error("This phone can't share files");
        let uri = given.uri;
        if (!given.scratch || !uri.endsWith(fileName)) {
          const named = new File(scratch(), fileName);
          if (named.exists) named.delete();
          new File(uri).copy(named);
          if (given.scratch) removeQuietly(uri);
          uri = named.uri;
        }
        await Sharing.shareAsync(uri, { mimeType: given.type || "application/octet-stream", dialogTitle: fileName });
        return fileName;
      } finally {
        if (given.scratch) setTimeout(() => removeQuietly(given.uri), 60_000);
      }
    },
    keepFile: async ([content, options], context) => {
      const o = (options ?? {}) as { name?: unknown; imageSize?: unknown; type?: unknown };
      const asked = string(o.name).trim();
      const given = await fileOf(content, asked || "file", o.type, context.viewId);
      let name = asked || given.name || `file.${extensionForType(given.type) || "bin"}`;
      let type = given.type || fileTypeOf(name);
      let uri = given.uri;
      let width: number | undefined;
      let height: number | undefined;
      const cleanup = given.scratch ? [given.uri] : [];
      try {
        const size = Number(o.imageSize);
        if (isImageType(type) && Number.isFinite(size) && size > 0) {
          const shrunk = await shrinkOnPhone(uri, type, Math.round(Math.min(VIEW_FILE_LIMITS.maxImageSize * 2, Math.max(VIEW_FILE_LIMITS.minImageSize, size))), 0.86, false);
          if (shrunk) {
            uri = shrunk.uri;
            type = shrunk.type;
            width = shrunk.width;
            height = shrunk.height;
            name = withExtension(name, type);
            cleanup.push(shrunk.uri);
          }
        }
        const file = new File(uri);
        const sizeBytes = file.size ?? 0;
        if (sizeBytes > VIEW_FILE_LIMITS.keepBytes) throw new Error(`keepFile takes files up to ${VIEW_FILE_LIMITS.keepBytes / 1024 / 1024} MB`);
        const client = getBackendClient();
        const keptType = type || "application/octet-stream";
        // Each kept file is a new one: a path taken meanwhile means another name, never the other file.
        const done = await uploadDriveFile(
          client,
          { path: keptFilePath(context.title, name, type), sizeBytes, contentType: keptType, finalizeContentType: keptType, source: "view" },
          async (prepared) => {
            const upload = await new UploadTask(file, prepared.uploadUrl, { httpMethod: "PUT", uploadType: UploadType.BINARY_CONTENT, headers: { "Content-Type": prepared.contentType } }).uploadAsync();
            if (upload.status < 200 || upload.status >= 300) throw new Error(`The upload to your Drive failed (${upload.status})`);
          },
          { nextPath: () => keptFilePath(context.title, name, type) },
        );
        const reply: KeptFileReply = {
          src: keptFileSrc(done.path),
          name: done.path.slice(done.path.lastIndexOf("/") + 1),
          type: done.contentType || type,
          size: done.sizeBytes,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        };
        return reply;
      } finally {
        for (const u of cleanup) removeQuietly(u);
      }
    },
    removeFile: async ([src]) => {
      await removeKeptFile(getBackendClient(), src);
    },
    "sound.play": phoneSound(),
  };
}

/** `stella.sound.play`: renders the sound to a WAV once (cached by what it is) and plays it. */
function phoneSound(): NonNullable<ViewCapabilities["sound.play"]> {
  const gate = soundGate();
  /** Rendered files, oldest first; a few dozen at most. */
  const files: File[] = [];
  return async ([sound, options], context) => {
    try {
      const { voices, volume } = soundVoices(sound, options);
      if (!voices.length) return;
      const seconds = soundLength(voices);
      if (!gate.take(context.viewId, seconds)) return;
      const dir = new Directory(Paths.cache, "view-sounds");
      if (!dir.exists) dir.create({ intermediates: true });
      const file = new File(dir, `${soundKey(voices, volume)}.wav`);
      if (!file.exists) {
        file.write(soundWav(soundSamples(voices, volume)));
        files.push(file);
        while (files.length > 48) removeQuietly(files.shift()!.uri);
      }
      if (!(await prepareSoundEffectAudioSession())) return;
      const player = createAudioPlayer({ uri: file.uri });
      const done = setTimeout(() => disposeAudioPlayer(player), seconds * 1000 + 2000);
      player.addListener("playbackStatusUpdate", (status) => {
        if (!status.didJustFinish) return;
        clearTimeout(done);
        disposeAudioPlayer(player);
      });
      player.play();
    } catch {
      // No sound is never an error for the view.
    }
  };
}
