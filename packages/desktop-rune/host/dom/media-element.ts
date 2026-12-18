import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { audioHooks, type AudioPlaybackHandle as AudioPlayback } from "../kernel/platform-vault";

const PUBLIC_DIR = path.resolve(import.meta.dir, "../../public");
const FETCHED_DIR = path.join(os.tmpdir(), "stella-rune-audio");
const MAX_DATA_CACHE_ENTRIES = 16;
const MAX_DATA_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_DATA_ENTRY_BYTES = 512 * 1024;

type OwnedFile = { refs: number; cached: boolean; bytes: number };
type DataCacheEntry = { file: string; bytes: number };
type LocalFileLease = { file: string; release(): void };

const ownedFiles = new Map<string, OwnedFile>();
const dataFileCache = new Map<string, DataCacheEntry>();
let dataCacheBytes = 0;
let fetchedDirReady = false;
let exitCleanupRegistered = false;
const EVENT_HANDLERS = ["play", "playing", "pause", "ended", "error", "loadstart", "loadeddata", "canplay", "canplaythrough", "volumechange", "timeupdate", "emptied"];

const registerExitCleanup = () => {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const file of ownedFiles.keys()) {
      try { rmSync(file, { force: true }); } catch {}
    }
    ownedFiles.clear();
    dataFileCache.clear();
    dataCacheBytes = 0;
  });
};

const maybeUnlinkOwned = (file: string) => {
  const meta = ownedFiles.get(file);
  if (!meta || meta.cached || meta.refs > 0) return;
  ownedFiles.delete(file);
  try { rmSync(file, { force: true }); } catch {}
};

const leaseOwnedFile = (file: string): LocalFileLease => {
  const meta = ownedFiles.get(file);
  if (meta) meta.refs += 1;
  let released = false;
  return {
    file,
    release() {
      if (released) return;
      released = true;
      const current = ownedFiles.get(file);
      if (!current) return;
      current.refs = Math.max(0, current.refs - 1);
      maybeUnlinkOwned(file);
    },
  };
};

const staticLease = (file: string): LocalFileLease => ({ file, release() {} });

const evictDataCache = () => {
  while (dataFileCache.size > MAX_DATA_CACHE_ENTRIES || dataCacheBytes > MAX_DATA_CACHE_BYTES) {
    const oldest = dataFileCache.entries().next().value as [string, DataCacheEntry] | undefined;
    if (!oldest) break;
    const [key, entry] = oldest;
    dataFileCache.delete(key);
    dataCacheBytes = Math.max(0, dataCacheBytes - entry.bytes);
    const meta = ownedFiles.get(entry.file);
    if (meta) {
      meta.cached = false;
      maybeUnlinkOwned(entry.file);
    }
  }
};

const touchDataCache = (key: string, entry: DataCacheEntry) => {
  dataFileCache.delete(key);
  dataFileCache.set(key, entry);
};

const extensionFor = (type: string, url: string) => {
  const fromUrl = /\.(mp3|wav|m4a|aac|aiff?|caf|ogg|oga|opus|webm|weba|flac|mp4)(?:$|[?#])/i.exec(url)?.[1];
  if (fromUrl) return fromUrl.toLowerCase();
  if (type.includes("wav")) return "wav";
  if (type.includes("ogg") || type.includes("opus")) return "ogg";
  if (type.includes("webm")) return "webm";
  if (type.includes("mp4") || type.includes("aac") || type.includes("m4a")) return "m4a";
  return "mp3";
};

const writeOwnedTempFile = (bytes: Uint8Array, contentType: string, href: string, name?: string): string => {
  registerExitCleanup();
  if (!fetchedDirReady) {
    mkdirSync(FETCHED_DIR, { recursive: true });
    fetchedDirReady = true;
  }
  const ext = extensionFor(contentType, href);
  const fileName = name ?? `${process.pid}-${randomUUID()}.${ext}`;
  const file = path.join(FETCHED_DIR, fileName);
  if (!existsSync(file)) writeFileSync(file, bytes);
  if (!ownedFiles.has(file)) {
    ownedFiles.set(file, { refs: 0, cached: false, bytes: bytes.byteLength });
  }
  return file;
};

async function localFile(src: string, base: string): Promise<LocalFileLease> {
  if (src.startsWith("data:")) {
    const cached = dataFileCache.get(src);
    if (cached && existsSync(cached.file)) {
      touchDataCache(src, cached);
      return leaseOwnedFile(cached.file);
    }
    if (cached) {
      dataFileCache.delete(src);
      dataCacheBytes = Math.max(0, dataCacheBytes - cached.bytes);
      const stale = ownedFiles.get(cached.file);
      if (stale) {
        stale.cached = false;
        maybeUnlinkOwned(cached.file);
      }
    }
    const comma = src.indexOf(",");
    if (comma < 0) throw new Error("Invalid data URL");
    const meta = src.slice(5, comma);
    const payload = src.slice(comma + 1);
    const isBase64 = /;base64$/i.test(meta);
    const contentType = meta.replace(/;base64$/i, "");
    let bytes: Uint8Array;
    if (isBase64) {
      bytes = Buffer.from(payload, "base64");
    } else {
      const response = await fetch(src);
      if (!response.ok) throw new Error(`${response.status} for data URL`);
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (bytes.byteLength <= MAX_CACHED_DATA_ENTRY_BYTES) {
      const hashName = `${process.pid}-${createHash("sha256").update(bytes).digest("hex").slice(0, 24)}.${extensionFor(contentType, "")}`;
      const file = writeOwnedTempFile(bytes, contentType, "", hashName);
      const owned = ownedFiles.get(file)!;
      owned.cached = true;
      const entry: DataCacheEntry = { file, bytes: bytes.byteLength };
      touchDataCache(src, entry);
      dataCacheBytes += entry.bytes;
      const lease = leaseOwnedFile(file);
      evictDataCache();
      return lease;
    }
    const file = writeOwnedTempFile(bytes, contentType, "");
    return leaseOwnedFile(file);
  }
  const url = new URL(src, base);
  if (url.protocol === "file:") return staticLease(fileURLToPath(url));
  if (url.origin === new URL(base).origin) {
    const file = path.join(PUBLIC_DIR, decodeURIComponent(url.pathname));
    if (file.startsWith(PUBLIC_DIR) && existsSync(file)) return staticLease(file);
  }
  const response = await fetch(url.href);
  if (!response.ok) throw new Error(`${response.status} for ${url.href.slice(0, 80)}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const file = writeOwnedTempFile(bytes, response.headers.get("content-type") ?? "", url.href);
  return leaseOwnedFile(file);
}

const outputUid = (sinkId: string) => (sinkId === "" || sinkId === "default" ? null : sinkId);
// The player's own reason goes with the error, so a page (and a check) sees why the sound didn't play.
const notPlayed = (playback: AudioPlayback) => `The audio could not be played${playback.failure ? `: ${playback.failure}` : "."}`;

export function installMediaElements(g: Record<string, any>, baseUrl: () => string) {
  class HTMLMediaElement extends EventTarget {
    src = "";
    preload = "auto";
    autoplay = false;
    loop = false;
    paused = true;
    ended = false;
    duration = NaN;
    readyState = 0;
    error: { code: number; message: string } | null = null;
    #volume = 1;
    #muted = false;
    #sinkId = "";
    #playback: AudioPlayback | null = null;
    #fileLease: LocalFileLease | null = null;
    #offset = 0;
    #playGen = 0;

    get volume() { return this.#volume; }
    set volume(value: number) {
      this.#volume = Math.max(0, Math.min(1, Number(value)));
      this.#playback?.setVolume(this.#muted ? 0 : this.#volume);
      this.#emit("volumechange");
    }
    get muted() { return this.#muted; }
    set muted(value: boolean) {
      this.#muted = Boolean(value);
      this.#playback?.setVolume(this.#muted ? 0 : this.#volume);
      this.#emit("volumechange");
    }
    get currentTime() { return this.#offset + (this.#playback?.elapsedSeconds ?? 0); }
    set currentTime(value: number) {
      if (Number(value) === 0) {
        this.#playGen += 1;
        if (this.#playback) {
          this.#playback.stop();
          this.#playback = null;
          this.#releaseLease();
          this.paused = true;
        }
      }
      this.#offset = 0;
    }
    get sinkId() { return this.#sinkId; }

    async setSinkId(sinkId: string) {
      const id = String(sinkId ?? "");
      if (outputUid(id) && !(await audioHooks.audioDevices()).some((d) => d.kind === "audiooutput" && d.deviceId === id)) {
        throw new DOMException(`Requested device not found: ${id}`, "NotFoundError");
      }
      this.#sinkId = id;
      this.#playback?.setOutput(outputUid(id));
    }

    async play() {
      if (this.#playback && !this.paused) {
        const playback = this.#playback;
        const started = await playback.playing;
        if (this.#playback !== playback) return;
        if (!started) throw new DOMException(notPlayed(playback), "NotSupportedError");
        return;
      }
      if (this.#playback) {
        const playback = this.#playback;
        const gen = this.#playGen;
        playback.resume();
        this.paused = false;
        this.#emit("play");
        const started = await playback.playing;
        if (this.#playGen !== gen || this.#playback !== playback) return;
        if (!started) throw new DOMException(notPlayed(playback), "NotSupportedError");
        if (!this.paused) this.#emit("playing");
        return;
      }
      const gen = ++this.#playGen;
      this.paused = false;
      this.ended = false;
      this.#emit("play");
      let lease: LocalFileLease;
      try {
        if (!this.src) throw new Error("No source");
        lease = await localFile(this.src, baseUrl());
      } catch (error) {
        if (this.#playGen !== gen) return;
        this.#fail(error);
        throw new DOMException("Failed to load because no supported source was found.", "NotSupportedError");
      }
      if (this.#playGen !== gen || this.paused) {
        lease.release();
        return;
      }
      const playback = audioHooks.playAudioFile(lease.file, { volume: this.#muted ? 0 : this.#volume, deviceId: outputUid(this.#sinkId) });
      if (!playback) {
        lease.release();
        this.paused = true;
        this.ended = true;
        this.#emit("ended");
        return;
      }
      this.#releaseLease();
      this.#fileLease = lease;
      this.#playback = playback;
      this.readyState = 4;
      void playback.finished.then((end) => {
        if (this.#playback !== playback) {
          lease.release();
          return;
        }
        this.#playback = null;
        if (this.#fileLease === lease) this.#fileLease = null;
        lease.release();
        if (end === "failed") return this.#fail(new Error(notPlayed(playback)));
        if (end !== "ended") return;
        if (this.loop) { this.paused = true; void this.play().catch(() => {}); return; }
        this.paused = true;
        this.ended = true;
        this.#emit("pause");
        this.#emit("ended");
      });
      const started = await playback.playing;
      if (this.#playGen !== gen) {
        if (this.#playback === playback) {
          this.#playback = null;
          this.#releaseLease();
          playback.stop();
        }
        return;
      }
      if (!started) throw new DOMException(notPlayed(playback), "NotSupportedError");
      if (!this.paused) this.#emit("playing");
    }

    pause() {
      if (!this.#playback) this.#playGen += 1;
      if (this.paused) return;
      this.paused = true;
      this.#playback?.pause();
      this.#emit("pause");
    }

    load() {
      this.#playGen += 1;
      this.#playback?.stop();
      this.#playback = null;
      this.#releaseLease();
      this.paused = true;
      this.#emit("emptied");
    }

    canPlayType(type: string) { return /^audio\//i.test(type) ? "maybe" : ""; }

    #releaseLease() {
      const lease = this.#fileLease;
      this.#fileLease = null;
      lease?.release();
    }

    #fail(error: unknown) {
      this.paused = true;
      this.error = { code: 4, message: error instanceof Error ? error.message : String(error) };
      this.#emit("error");
    }

    #emit(type: string) {
      const event = new Event(type);
      this.dispatchEvent(event);
      const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
      if (typeof handler === "function") handler.call(this, event);
    }
  }
  for (const type of EVENT_HANDLERS) (HTMLMediaElement.prototype as unknown as Record<string, unknown>)[`on${type}`] = null;

  class HTMLAudioElement extends HTMLMediaElement {}
  class Audio extends HTMLAudioElement {
    constructor(src?: string) { super(); if (src) this.src = src; }
  }
  g.HTMLMediaElement = HTMLMediaElement;
  g.HTMLAudioElement = HTMLAudioElement;
  g.Audio = Audio;
}
