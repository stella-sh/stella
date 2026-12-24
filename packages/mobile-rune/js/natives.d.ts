/** What the iOS app (ios/StellaRune/JSRuntime.swift) gives the JS thread. Android gives the same. */
declare const __native: {
  env: {
    resources: string;
    /** The folder of the app.js running now: `resources` for the baked bundle, else an over-the-air one's (its assets sit beside it). */
    bundle?: string;
    /** Which bundle runs: the baked one or an over-the-air update (ios/StellaRune/Ota.swift, android Ota.kt). */
    ota?: { source: "baked" | "ota"; jsVersion: number; bundleId?: string; abi: string; channel: string };
    documents: string;
    caches: string;
    tmp: string;
    platform: "ios" | "android";
    osVersion: string;
    model: string;
    /** The phone's name (UIDevice.name: "iPhone" unless the app may read the user's own). */
    deviceName?: string;
    /** How many times this process has started the JS again (`app.reload`). */
    reloads?: number;
    scale: number;
    width: number;
    height: number;
    dark: boolean;
    processStartMs: number;
    locale: string;
    /** Android: the user agent the app sends on its own HTTP requests (navigator.userAgent matches it). */
    userAgent?: string;
    /** iOS: the app plays `<video>` itself (ios/StellaRune/Playback.swift, with Picture in Picture), as Android always does; absent on binaries before it. */
    appVideo?: boolean;
    /** The phone player can overlap Music's two decks; older binaries play one clip at a time. */
    musicOverlap?: boolean;
    /** Rune aa2af4ebd: small damage patches see newly added image atlas pages. */
    subtargetAtlasUpdates?: boolean;
    runePageV1?: boolean;
    /** Android: password fields show the platform's dots; absent on binaries whose fields show plain text (js/secure-input.ts). */
    secureDots?: boolean;
    args: string[];
    env: Record<string, string>;
  };
  /** Engine frames: one or more `[u32 LE length][ops…]` frames. */
  push(frame: Uint8Array): void;
  /** `views.deliver` as JSON (`{id, messages}`), handed to the view's run at once rather than with the next frame's ops. iOS only. */
  viewsDeliver?(json: string): void;
  /** `s` as UTF-8 into `dest` from byte `at`, which needs three bytes a UTF-16 unit; the bytes written, -1 without the room. iOS only. */
  encodeUtf8Into?(s: string, dest: Uint8Array, at: number): number;
  log(level: string, message: string): void;
  now(): number;
  epochNow(): number;
  setTimer(id: number, ms: number, repeats: boolean): void;
  clearTimer(id: number): void;
  /** Requests one CADisplayLink-synced animation frame callback (`__rafFire(atMs)`). iOS only. */
  requestFrame?(): void;
  /** An app command (JSON): share, openURL, haptic, perf.start/stop, firstContent, ... */
  post(json: string): void;
  storageGet(key: string): string | null;
  storageSet(key: string, value: string): void;
  storageRemove(key: string): void;
  storageKeys(): string[];
  /** Secrets that must not sit in `storage`, on this device only: the Keychain (iOS), KeyStore-encrypted preferences (Android). */
  secureGet?(key: string): string | null;
  secureSet?(key: string, value: string): boolean;
  secureRemove?(key: string): void;
  random(count: number): Uint8Array;
  digest(alg: string, data: Uint8Array): Uint8Array;
  hmac(alg: string, key: Uint8Array, data: Uint8Array): Uint8Array;
  readFile(path: string): Uint8Array | null;
  /** Up to `length` bytes of a file from `offset`, without reading the rest of it. */
  readFileRange(path: string, offset: number, length: number): Uint8Array | null;
  readText(path: string): string | null;
  writeFile(path: string, data: Uint8Array | string): boolean;
  /** `writeFile` whose bytes reach the disk on a background queue, in call order (and before any later `writeFile`). iOS. */
  writeFileLater?(path: string, data: Uint8Array | string): void;
  /**
   * `writeFile` that returns at once: the bytes are taken on the JS thread, written on the app's
   * file queue in call order, and `readText` of the path answers with them until they're on disk.
   * Newer iOS builds; older ones lack it.
   */
  writeFileAsync?(path: string, data: Uint8Array | string): void;
  /** Adds bytes to the end of a file, creating it (and its folder) when it isn't there. */
  appendFile(path: string, data: Uint8Array): boolean;
  /** Renames a file, replacing any file already at `to`. */
  moveFile(from: string, to: string): boolean;
  removeFile(path: string): boolean;
  /** The names in a folder, sorted. */
  listFiles?(path: string): string[];
  /** iPhone: where a page loads its granted Drive media from (ios/StellaRune/ViewMedia.swift). */
  viewMediaOrigin?(): string | null;
  /** A file's size in bytes, -1 when it isn't there. */
  fileSize(path: string): number;
  /**
   * The lag recorder (LagRecorder.swift), iOS. `lagBusy` is this thread's work since it was last
   * asked, timed around every call the app makes into JS: milliseconds busy, the longest call,
   * what that call was, socket messages in, and the longest a task waited past its time for this
   * thread (a stall). `lagStallReset` forgets the stall so far. `lagJs` hands over the two-second
   * report; `lagRev` counts the lines the log has had.
   */
  lagBusy?(): [busyMs: number, longestMs: number, longest: string, socketMessages: number, stallMs?: number];
  lagStallReset?(): void;
  lagJs?(json: string): void;
  lagRev?(): number;
  /** Something the user did, for the lag recorder to measure apart for `seconds` from now. */
  lagMark?(kind: "send" | "viewer" | "sheet", seconds: number): void;
  /** `req.bodyFile`: the body streams from that file instead of `body`, its progress coming as `sent` events. */
  fetch(id: number, req: { url: string; method: string; headers: Record<string, string>; redirect?: string; credentials?: string; bodyFile?: string }, body: Uint8Array | string | undefined): void;
  fetchAbort(id: number): void;
  wsOpen(id: number, url: string, protocols: string[]): void;
  wsSend(id: number, data: string | Uint8Array): void;
  wsClose(id: number, code: number, reason: string): void;
};
