// `globalThis.stella.views`: Stella Views on the Rune desktop. A view is a `.view.tsx` file; its
// program runs in the engine (engine/src/views.rs) and the UI renders the trees it posts
// (ui/views). The host keeps one session per file, outside the hot-swapped UI, watches the file
// so an agent's edit swaps the running view in place, and keeps the view's storage on disk. A view
// whose file isn't on this computer (made in the cloud, by another computer, or by a task) runs from
// the newest source the conversation carries, as on the web and the phone.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { ViewLiveDataSync, newestViewData, sameViewData, type TimedViewData, type ViewDataBackend } from "@stella/views/live-data";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { ViewSession, type ViewCanvasListener, type ViewCapabilities, type ViewDispatchOptions, type ViewRelease, type ViewRun, type ViewSnapshot, type ViewStorage, type ViewVm } from "@stella/views/session";
import type { ViewCallMethod, ViewMessage, ViewPost, ViewTheme } from "@stella/views/protocol";
import { VIEW_HOST_FEATURES } from "@stella/views/protocol";
import { latestConversationViews, supersedesConversationView, viewOwnedBy, type ConversationView, type ViewToolEvent } from "@stella/views/conversation";
import {
  applyViewRestore,
  conversationViewRelPath,
  isViewPath,
  viewDataPath as dataPathFor,
  viewHostMarkerPath,
  viewIdentityFromPath,
  viewIdentityIndexPath,
  viewKey as hash,
  viewSourceHash,
  viewStatusPath,
  viewTitle as titleFor,
  type ViewHostMarker,
  type ViewIdentityIndex,
  type ViewStatusFile,
} from "@stella/views/files";
import { ViewHistory, previewStorage, restoreCardArgs, restoredVersion, viewPreviewKey, type ViewPublishBackend, type ViewVersion } from "@stella/views/history";
import {
  MovableViewStorage,
  ViewStorageSync,
  backendViewStorageRemote,
  normalizeViewStorageRecord,
  syncedViewId,
  viewSlugFromPath,
  type ViewStorageBackend,
  type ViewStorageDisk,
  type ViewStorageRemote,
} from "@stella/views/storage-sync";
import { requireViewOpenableUrl } from "@stella/views/links";
import { publicFetch, publicFetchBytes } from "./public-fetch";
import { HELPER_TOKEN_HEADER, createViewHelpers, type ViewHelpers } from "./view-helpers";
import { remoteHelperCalls } from "./helper-remote";
import { withRemoteHelpers, type RemoteHelpers } from "@stella/views/remote-helper";
import { isLoopbackHost } from "@stella/views/network";
import { VIEW_ASK_SYSTEM, askImageFromBytes, runViewAsk, viewAskPlan, type AskImage } from "@stella/views/ask";
import { disposeImageWorker, viewFileCapabilities, viewFileStore, type ViewFileStore } from "./view-files";
import { viewFolderCapabilities } from "./view-folders";
import { viewMediaCapabilities, viewScratchDir } from "./view-media";
import { watchDir } from "./dir-watch";
import { createViewShots, type DrawnViewShot, type ViewShotJob } from "./view-shots";
import { driveImagePath, type ViewDriveClient } from "@stella/views/picked-files";
import type { engine as BridgeEngine, onEngineEvent as BridgeOn } from "../bridge";
import { mainContext } from "../services/main-context";
import { scheduleHostShrink } from "../services/memory-trim";
import { VIEW_ASK_IMAGE_LIMITS, VIEW_ASK_LIMITS, VIEW_SEND_TRIGGER, viewDrivePath } from "@stella/contracts/backend/views";
import { STELLA_SEND_MESSAGE_EVENT, type StellaSendMessageDetail } from "../../ui/shared/lib/stella-send-message";
import { LLM_ROUTE_FAILURE_MARKERS } from "@stella/contracts/llm-route-failure";
import { isRemoteConversationId } from "@stella/contracts/p2p";
import { inlineViewLegacyPath, inlineViewStorageId, isInlineViewPath } from "@stella/contracts/inline-views";

type Engine = typeof BridgeEngine;
type On = typeof BridgeOn;

const KEEP_ALIVE_MS = 60_000;
/** One-shot still thumbnail captures (chat cards) release their idle VM promptly instead of keeping 20 preview VMs alive for a minute. */
const STILL_KEEP_ALIVE_MS = 5_000;
/** The space a view has in its chat card (640 wide, less its padding), until the card says. */
const CARD_VIEWPORT = { width: 606, height: 460 };
/** A frame the engine doesn't answer in time (an engine without `views.frame`) comes from a timer. */
const FRAME_FALLBACK_MS = 100;
/**
 * The engine answers `views.start` within milliseconds. Past this, the view's status says why it
 * hasn't started (the `view` tool waits 3 s and reports it) and the log says so.
 */
const ENGINE_START_WARN_MS = 1500;
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;
/** The Rune renderer (ui/views/ViewRenderer.tsx) draws every optional feature. */
const FEATURES = [...VIEW_HOST_FEATURES];

export { isViewPath };

const dataDir = () => process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella");

function engineVm(engine: Engine, on: On): ViewVm {
  let seq = 0;
  return {
    async start(program, input, events, limits) {
      const id = `view-${++seq}-${Date.now().toString(36)}`;
      const off = on("views", (event) => {
        if (event.id !== id) return;
        if (event.kind === "posts") events.posts((event.posts ?? []) as ViewPost[]);
        else if (event.kind === "warning") events.warning?.(event.message ?? "");
        else if (event.kind === "exit") {
          off();
          events.exit({ kind: event.exit ?? "stopped", ...(event.message ? { message: event.message } : {}) });
        }
      });
      try {
        await engine.views.start({ id, program, input, sliceMs: limits.sliceMs, heapBytes: limits.heapBytes });
      } catch (error) {
        off();
        throw error;
      }
      const run: ViewRun = {
        deliver: (messages: ViewMessage[]) => engine.views.deliver(id, messages),
        stop: () => {
          off();
          engine.views.stop(id);
          scheduleHostShrink();
        },
      };
      return run;
    },
  };
}

/** Where a view kept its storage before it synced: by its file's path (still used for a file no conversation names). */
const legacyStorageFile = (viewPath: string, filePath = inlineViewLegacyPath(viewPath) ?? viewPath) => join(dataDir(), "views", `${basename(filePath).replace(/[^\w.-]+/gu, "_").slice(0, 60)}-${hash(filePath)}`, "storage.json");

const readJsonFile = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
};

const writeJsonFile = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
};

const readLegacy = (filePath: string): Record<string, unknown> | null => {
  const parsed = readJsonFile(legacyStorageFile(filePath));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
};

/**
 * The views' frame clock: each request asks the engine for the main window's next display frame
 * (`views.frame`), and that frame's event runs every callback waiting, with its time. Times sit on
 * the display's refresh grid, so `useFrame`'s dt is a whole number of refreshes rather than a
 * timer's drift (a frame due on screen wins over when it was drawn, when the platform says).
 */
function displayFrameClock(engine: Engine, on: On, now: () => number) {
  let queue: Array<(time: number) => void> = [];
  let asked = false;
  let fallback: ReturnType<typeof setTimeout> | null = null;
  let grid: { anchor: number; period: number } | null = null;
  let last = -Infinity;
  const run = (time: number) => {
    asked = false;
    if (fallback) nativeClearTimeout(fallback);
    fallback = null;
    const callbacks = queue;
    queue = [];
    last = Math.max(last, time);
    for (const fn of callbacks) fn(time);
  };
  const onGrid = (at: number, hz: number | undefined) => {
    if (!hz || !Number.isFinite(hz) || hz < 20) return at;
    const period = 1000 / hz;
    if (!grid || Math.abs(grid.period - period) > 0.01) grid = { anchor: at, period };
    let time = grid.anchor + Math.round((at - grid.anchor) / period) * period;
    // The system clock and the display's drift apart slowly: follow the display.
    if (Math.abs(time - at) > period / 2) {
      grid = { anchor: at, period };
      time = at;
    }
    return time <= last ? last + period : time;
  };
  const offViewsFrame = on("views", (event) => {
    if (event.kind !== "frame" || event.id !== "" || !asked) return;
    const epoch = event.presentsAt ?? event.started ?? event.at;
    run(onGrid(epoch - performance.timeOrigin, event.hz));
  });
  const request = (fn: (time: number) => void) => {
    queue.push(fn);
    if (asked) return;
    asked = true;
    engine.views.frame();
    fallback = nativeSetTimeout(() => run(now()), FRAME_FALLBACK_MS);
  };
  return Object.assign(request, {
    dispose() {
      offViewsFrame();
      if (fallback) nativeClearTimeout(fallback);
      fallback = null;
      queue = [];
      asked = false;
    },
  });
}

function fileStorage(filePath: string): ViewStorage {
  const file = legacyStorageFile(filePath);
  let values: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const read = (): Record<string, unknown> => (values ??= readLegacy(filePath) ?? {});
  const write = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      writeJsonFile(file, read());
    }, 150);
  };
  return {
    load: async () => ({ ...read() }),
    set: async (key, value) => {
      read()[key] = value;
      write();
    },
    remove: async (key) => {
      delete read()[key];
      write();
    },
    clear: async () => {
      values = {};
      write();
    },
  };
}

/**
 * Synced views' storage on this computer: one file per view, named by its synced id, in a folder per
 * account (`views/synced/a-<hash>/`). Records from before they were kept per account sit in
 * `views/synced/` itself.
 */
const syncedDisk = (): ViewStorageDisk => {
  const fileFor = (viewId: string, account: string | null) =>
    join(dataDir(), "views", "synced", ...(account === null ? [] : [`a-${hash(account)}`]), `${viewId.split("/").pop()!.replace(/[^\w.-]+/gu, "_").slice(0, 60)}-${hash(viewId)}.json`);
  return {
    read: async (viewId, account) => normalizeViewStorageRecord(readJsonFile(fileFor(viewId, account))),
    write: async (viewId, record, account) => writeJsonFile(fileFor(viewId, account), record),
  };
};

/** A view's synced id from its path, for a view in a chat's own folder (`outputs/views/<conversation>/<slug>.view.tsx`). */
const viewIdFromPath = (filePath: string): string | null => {
  const named = viewIdentityFromPath(filePath);
  return named ? syncedViewId(named.conversationId, named.slug) : null;
};

/**
 * Which synced view each file is, learned from the conversations that made them (the `view` tool's
 * calls) and kept on disk, so a view opened from its file (the panel after a restart, a file moved
 * elsewhere) still finds its storage: by path, and by source, which a moved file keeps.
 */
function identityIndex() {
  // The `view` tool reads it too, to keep a chat's view from before views had a folder per chat at its old path.
  const file = viewIdentityIndexPath(dataDir());
  const LIMIT = 2000;
  type Index = ViewIdentityIndex;
  let index: Index | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const read = (): Index => {
    if (index) return index;
    const parsed = readJsonFile(file) as Partial<Index> | null;
    index = { byPath: { ...(parsed?.byPath ?? {}) }, bySource: { ...(parsed?.bySource ?? {}) } };
    return index;
  };
  const trim = (map: Record<string, string>) => {
    const keys = Object.keys(map);
    for (const key of keys.slice(0, Math.max(0, keys.length - LIMIT))) delete map[key];
  };
  const save = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try {
        writeJsonFile(file, read());
      } catch (error) {
        console.error("[views] couldn't save the views identity index:", error);
      }
    }, 300);
    timer.unref?.();
  };
  return {
    lookup(filePath: string, source: string | null): string | null {
      const { byPath, bySource } = read();
      if (elsewhere.has(filePath) && byPath[filePath]) return byPath[filePath];
      const named = viewIdFromPath(filePath);
      if (named) return named;
      return byPath[filePath] ?? (source ? (bySource[viewSourceHash(source)] ?? null) : null);
    },
    remember(filePath: string, viewId: string, source: string | null) {
      const current = read();
      let changed = false;
      if (current.byPath[filePath] !== viewId) {
        delete current.byPath[filePath];
        current.byPath[filePath] = viewId;
        changed = true;
      }
      if (source) {
        const key = viewSourceHash(source);
        if (current.bySource[key] !== viewId) {
          current.bySource[key] = viewId;
          changed = true;
        }
      }
      if (!changed) return;
      trim(current.byPath);
      trim(current.bySource);
      save();
    },
  };
}

/** Caps on `stella.ask`: the backend's (`views.ask`, which the web and phones call), and a per-view rate. */
const ASK = { ...VIEW_ASK_LIMITS, perViewPerMinute: 10 } as const;
/** IP location is city-level at best. */
const IP_ACCURACY_M = 25_000;
const LOCATION_TTL_MS = 5 * 60_000;
/** Views reopen as Stella starts, before the sign-in gives the model a route: an ask waits this long for one. */
const ASK_ROUTE_WAIT_MS = 15_000;

type Runner = {
  runOneShotCompletion(request: {
    agentType: string;
    systemPrompt?: string;
    userText: string;
    maxOutputTokens?: number;
    reasoningEffort?: "low";
    images?: Array<{ data: string; mimeType: string }>;
    streamId?: string;
  }): Promise<{ text: string }>;
  /** Absent on a runtime from before streaming one-shot replies. */
  onOneShotDelta?(listener: (event: { streamId?: string; delta?: unknown }) => void): () => void;
};

/** The bytes of an image a view's `ask` looks at: inline, from the public internet, or from the user's Drive. */
async function desktopAskImage(image: AskImage, drive: ViewDriveClient | null): Promise<{ data: string; mimeType: string }> {
  if (image.kind === "data") return { data: image.base64, mimeType: image.mimeType };
  let bytes: Uint8Array;
  let declared: string | undefined;
  if (image.kind === "drive") {
    const linked = driveImagePath(image.src);
    const path = linked ? viewDrivePath(linked) : null;
    if (!path) throw new Error("ask reads Drive images views kept (in Views/), not other Drive files");
    if (!drive) throw new Error("ask reads kept images only while you're signed in to Stella");
    const { url, contentType } = await drive.call("drive.fileUrl", { path });
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`ask couldn't read ${path} from your Drive (${response.status})`);
    bytes = new Uint8Array(await response.arrayBuffer());
    declared = contentType;
  } else {
    const response = await publicFetchBytes(new URL(image.url), {}, { allowPrivate: process.env.STELLA_VIEWS_LOCAL_NETWORK === "1", timeoutMs: 30_000, maxBytes: VIEW_ASK_IMAGE_LIMITS.maxImageBytes });
    if (response.status < 200 || response.status >= 300) throw new Error(`ask couldn't read the image at ${new URL(image.url).host} (${response.status})`);
    bytes = response.bytes;
    declared = response.headers["content-type"]?.split(";")[0]?.trim();
  }
  const { base64, mimeType } = askImageFromBytes(bytes, declared);
  return { data: base64, mimeType };
}

/** Calls per key within a sliding window. */
function rateLimiter() {
  const calls = new Map<string, number[]>();
  return (key: string, limit: number, windowMs: number): boolean => {
    const at = performance.now();
    const recent = (calls.get(key) ?? []).filter((t) => at - t < windowMs);
    if (recent.length >= limit) return false;
    recent.push(at);
    calls.set(key, recent);
    return true;
  };
}

/** A notice for the surfaces showing a view (what a capability did without a window of its own). */
export type ViewNotice = { filePath: string; kind: "copied" };

/**
 * The local desktop Apps among the running views: an App whose file is on this computer with a helper
 * beside it (view-helpers.ts). Only they reach this computer's loopback, their helper and folders.
 */
type LocalApps = {
  /** The App's file when the view is a local desktop App whose helper Stella saved here (unchanged since). */
  fileOf: (viewId: string) => string | null;
  /** Why the helper beside this view doesn't run, when one is there. */
  refusal: (viewId: string) => string | null;
  helpers: ViewHelpers;
  /** Starts the helper of an App already open in a full surface whose helper came after it opened. */
  claim: (viewId: string) => void;
};

const localAppOnly = (method: string) => `${method} works only in a desktop App with a local helper (the view tool's helper), on the computer it was made on`;

function capabilities(engine: Engine, notice: (viewId: string, kind: ViewNotice["kind"]) => void, drive: () => ViewDriveClient | null, apps: LocalApps, files: ViewFileStore, more: ViewCapabilities): ViewCapabilities {
  const string = (v: unknown) => (typeof v === "string" ? v : String(v ?? ""));
  const allowed = rateLimiter();
  let located: { at: number; value: { latitude: number; longitude: number; accuracy: number } } | null = null;
  const ipLocation = async (): Promise<{ latitude: number; longitude: number; accuracy: number } | null> => {
    const sources: Array<[string, (j: Record<string, unknown>) => [unknown, unknown]]> = [
      ["https://ipapi.co/json/", (j) => [j.latitude, j.longitude]],
      ["https://ipwho.is/", (j) => [j.latitude, j.longitude]],
    ];
    for (const [url, read] of sources) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" } });
        if (!response.ok) continue;
        const [latitude, longitude] = read((await response.json()) as Record<string, unknown>);
        if (typeof latitude === "number" && typeof longitude === "number") return { latitude, longitude, accuracy: IP_ACCURACY_M };
      } catch {
        // The next source.
      }
    }
    return null;
  };
  return {
    ask: async (args, context) => {
      const plan = viewAskPlan(args);
      if (!allowed(`view:${context.viewId}`, ASK.perViewPerMinute, 60_000)) throw new Error(`ask is limited to ${ASK.perViewPerMinute} calls a minute per view`);
      if (!allowed("all", ASK.perHour, 3_600_000)) throw new Error(`ask is limited to ${ASK.perHour} calls an hour`);
      const runner = mainContext()?.state.stellaHostRunner as Runner | null | undefined;
      if (!runner) throw new Error("Stella's model isn't ready yet");
      const imagesOf = (images: AskImage[]) => Promise.all(images.map((image) => desktopAskImage(image, drive())));
      return await runViewAsk(
        plan,
        async ({ prompt, system, images, onDelta }) => {
          const resolved = await imagesOf(images);
          const streamId = onDelta && runner.onOneShotDelta ? `view-ask-${crypto.randomUUID()}` : undefined;
          const stop = streamId
            ? runner.onOneShotDelta!((event) => {
                if (event?.streamId === streamId && typeof event.delta === "string") onDelta!(event.delta);
              })
            : null;
          const once = () =>
            Promise.race([
              runner.runOneShotCompletion({
                agentType: "general",
                systemPrompt: system ? `${VIEW_ASK_SYSTEM}\n\n${system}` : VIEW_ASK_SYSTEM,
                userText: prompt,
                maxOutputTokens: ASK.maxOutputTokens,
                reasoningEffort: "low",
                ...(resolved.length ? { images: resolved } : {}),
                ...(streamId ? { streamId } : {}),
              }),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Stella's model didn't answer within ${ASK.timeoutMs / 1000} s`)), ASK.timeoutMs).unref?.()),
            ]);
          try {
            // Until the sign-in settles there is no route to Stella's model; a view asking as it opens
            // waits for it (someone signed out still gets the error, after the wait).
            const until = performance.now() + ASK_ROUTE_WAIT_MS;
            for (let delay = 250; ; delay = Math.min(delay * 2, 2_000)) {
              try {
                return (await once()).text;
              } catch (error) {
                const noRoute = error instanceof Error && error.message.includes(LLM_ROUTE_FAILURE_MARKERS["no-stella-route"]);
                if (!noRoute || performance.now() + delay > until) throw error;
                await new Promise((resolve) => setTimeout(resolve, delay));
              }
            }
          } finally {
            stop?.();
          }
        },
        context.progress,
      );
    },
    share: async ([content], context) => {
      // No desktop here has a share sheet a view can open, so what would be shared is copied.
      const c = (content ?? {}) as { text?: unknown; url?: unknown; title?: unknown };
      const text = [c.title, c.text, c.url].map((v) => (v === undefined || v === null ? "" : string(v).trim())).filter(Boolean).join("\n");
      if (!text) throw new Error("share needs text, a url or a title");
      await engine.clipboard.writeText(text);
      notice(context.viewId, "copied");
    },
    location: async () => {
      if (located && performance.now() - located.at < LOCATION_TTL_MS) return located.value;
      let value: { latitude: number; longitude: number; accuracy: number } | null = null;
      try {
        const fix = await engine.location(10_000);
        value = { latitude: fix.latitude, longitude: fix.longitude, accuracy: fix.accuracy };
      } catch {
        value = await ipLocation();
      }
      if (value) located = { at: performance.now(), value };
      return value;
    },
    fetch: async ([url, init], context) => {
      const target = new URL(string(url));
      const options = (init ?? {}) as { method?: string; headers?: Record<string, string>; body?: unknown };
      const headers = options.headers;
      // A local desktop App also reaches its own helper (that endpoint only, with its token, checked at
      // every redirect hop); every other view, and every other address, the public internet only.
      const app = apps.fileOf(context.viewId);
      const endpoint = app ? apps.helpers.endpoint(app) : null;
      const helper = endpoint ? { port: endpoint.port, headers: { [HELPER_TOKEN_HEADER]: endpoint.token } } : null;
      return await publicFetch(
        target,
        { ...(options.method ? { method: string(options.method) } : {}), ...(headers ? { headers } : {}), ...(typeof options.body === "string" ? { body: options.body } : {}) },
        { allowPrivate: process.env.STELLA_VIEWS_LOCAL_NETWORK === "1", helper, timeoutMs: app && isLoopbackHost(target.hostname) ? 300_000 : 30_000, maxBytes: 8 * 1024 * 1024 },
      );
    },
    "helper.url": async (_args, context) => {
      const app = apps.fileOf(context.viewId);
      if (!app) throw new Error(apps.refusal(context.viewId) ?? localAppOnly("stella.helper()"));
      apps.claim(context.viewId);
      return await apps.helpers.url(app);
    },
    "clipboard.writeText": async ([text]) => {
      await engine.clipboard.writeText(string(text));
    },
    "clipboard.readText": async () => engine.clipboard.readText(),
    openUrl: async ([url]) => {
      await engine.shell.openExternal(requireViewOpenableUrl(url).toString());
    },
    notify: async ([title, options], context) => {
      const body = (options as { body?: string } | undefined)?.body;
      await engine.notify({ id: `view-${context.viewId}-${Date.now()}`, title: string(title) || context.title, ...(body ? { body } : {}) });
    },
    haptic: async () => undefined,
    send: async ([text], context) => {
      const message = string(text).trim();
      if (message) await sendToChat(message, context.title);
    },
    ...viewFileCapabilities(engine, drive, files),
    // Folders the user picks for a view, the microphone and speech to text (view-folders.ts, view-media.ts).
    ...more,
  };
}

type Entry = {
  session: ViewSession;
  filePath: string;
  storage: MovableViewStorage;
  viewId: string | null;
  /** Stops following its file and data file (watchFile). */
  unwatch: (() => void) | null;
  /** A read of its file and data file due shortly (`touch`): a burst of change events reads them once. */
  touchTimer?: ReturnType<typeof setTimeout> | null;
  refs: number;
  /** How many of the surfaces holding it are on screen: with none, its frames wait (ViewSession.setVisible). */
  shown: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  /** Earliest timestamp (epoch ms) this entry may close after a non-still surface held it, so a late still release never cuts a real tab's 60 s warm window. */
  fullCloseAt: number;
  lastSource: string | null;
  lastData: string | null;
  sourceHash: string;
  /** The file isn't on this computer: the view runs from the conversation's copy until it lands here. */
  remote: boolean;
  /** A preview of an older version (its own run beside the live one): the source it runs. */
  preview?: string;
  /** A restored source on its way in from the file: it swaps in like an edit, fresh if the carried state breaks it. */
  restoring?: string;
  /** The account's live data for this view, while it is watched (`@stella/views/live-data`). */
  live: TimedViewData | null;
  liveOff: (() => void) | null;
  /** The data file's time when live data last went into it, so an edit here since then isn't overwritten by older data. */
  liveWrittenAt: number;
  /** Why its run hasn't started (the engine hasn't answered), for the status file and the `view` tool. */
  waiting?: string | null;
  /** Its status file (`statusWriter`): `write` what the session has now, `picked` a new source read from the file. */
  status?: ReturnType<typeof statusWriter>;
  /** Full surfaces (a tab, a window) showing it as an App: its local helper runs while there is one. */
  appSurfaces?: number;
  /** Its hold on the local helper (view-helpers.ts), taken once it is an App open in a full surface with a helper beside it. */
  helperHold?: (() => void) | null;
};

/** The data a view with no file here runs with: the newer of its version's and the account's live data. */
const remoteViewData = (view: ConversationView | undefined, live: TimedViewData | null): TimedViewData | null =>
  newestViewData(view && view.data !== undefined ? { data: view.data, at: view.dataAt ?? view.createdAt } : null, live);

export type DesktopViewsBackend = ViewStorageBackend & ViewDataBackend & Partial<ViewPublishBackend>;

/** Whether a view's file is on this computer (a cloud view's path is a Drive path, not a local one). */
const isLocalViewFile = (filePath: string): boolean => isAbsolute(filePath) && existsSync(filePath) && !elsewhere.has(filePath);

/** Views of paired computers' chats: their files are on those computers, whatever is at the same path here. */
const elsewhere = new Set<string>();

/**
 * Keeps the view's status file current while it is open, so the agent tool that wrote the source
 * can tell whether it rendered (and how fast) or what broke, without a channel to this process.
 * `picked` marks a new source read from the file: it shows as loading until the session has
 * something of its own (a first tree or a swap, a problem, an end), not the old run's.
 */
function statusWriter(entry: { filePath: string; sourceHash: string; refs: number; waiting?: string | null }) {
  const file = viewStatusPath(entry.filePath);
  let pending: { hash: string; first: number | null; swap: number | null; problem: unknown } | null = null;
  let last = "";
  let lastSource = "";
  let lastStatus = "";
  let lastProblem: unknown = undefined;
  let lastRenderMs: number | null = null;
  let lastShown = false;
  let lastWaiting: string | null = null;
  let ready = false;
  let failed = false;
  const write = (current: ViewSnapshot) => {
    let snapshot = current;
    if (pending && pending.hash !== entry.sourceHash) pending = null;
    if (pending) {
      const settled =
        snapshot.status === "failed" ||
        snapshot.status === "stopped" ||
        snapshot.problem !== pending.problem ||
        snapshot.firstRenderMs !== pending.first ||
        snapshot.swapMs !== pending.swap;
      if (settled) pending = null;
      else snapshot = { ...snapshot, status: "loading", problem: null, firstRenderMs: null, swapMs: null };
    }
    const shown = entry.refs > 0;
    const renderMs = snapshot.swapMs ?? snapshot.firstRenderMs;
    const waiting = snapshot.status === "loading" ? (entry.waiting ?? null) : null;
    if (
      !entry.sourceHash ||
      (entry.sourceHash === lastSource &&
        snapshot.status === lastStatus &&
        snapshot.problem === lastProblem &&
        renderMs === lastRenderMs &&
        shown === lastShown &&
        waiting === lastWaiting)
    ) {
      return;
    }
    lastSource = entry.sourceHash;
    lastStatus = snapshot.status;
    lastProblem = snapshot.problem;
    lastRenderMs = renderMs;
    lastShown = shown;
    lastWaiting = waiting;
    const status: Omit<ViewStatusFile, "at"> = {
      filePath: entry.filePath,
      source: entry.sourceHash,
      status: snapshot.status,
      problem: snapshot.problem,
      renderMs,
      shown,
      ...(waiting ? { waiting } : {}),
    };
    const text = JSON.stringify(status);
    if (text === last) return;
    last = text;
    const put = () => {
      if (!ready) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      ready = true;
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...status, at: Date.now() } satisfies ViewStatusFile));
      renameSync(tmp, file);
    };
    try {
      try {
        put();
      } catch (error) {
        // Its folder in the temp folder was emptied away (a cleaner): made again once.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !ready) throw error;
        ready = false;
        put();
      }
      failed = false;
    } catch (error) {
      // The view runs without it, but the `view` tool can't tell what happened: say so once.
      if (!failed) console.error(`[views] can't write the status of ${basename(entry.filePath)} (${file}):`, error instanceof Error ? error.message : error);
      failed = true;
    }
  };
  const picked = (current: ViewSnapshot) => {
    pending = { hash: entry.sourceHash, first: current.firstRenderMs, swap: current.swapMs, problem: current.problem };
    write(current);
  };
  return { write, picked };
}

type Message = { toolEvents?: readonly ViewToolEvent[] };

export function createViewsHost(engine: Engine, on: On) {
  const entries = new Map<string, Entry>();
  /** O(1) index from session.id to its Entry for capability calls (`fetch`, `helper`, `pickFolder`, `share`). */
  const entriesBySessionId = new Map<string, Entry>();
  /** The newest version of each view the open conversations carry, by file path. */
  const known = new Map<string, ConversationView>();
  const scanned = new WeakMap<readonly ViewToolEvent[], Map<string, ConversationView>>();
  const emptyEvents = new WeakSet<readonly ViewToolEvent[]>();
  let lastOfferedMessages: readonly Message[] | null = null;
  let lastOfferedLength = -1;
  let lastOfferedTail: Message | undefined = undefined;
  let lastOfferedConversation: string | null | undefined = undefined;
  const sync = new ViewStorageSync(syncedDisk(), (message, detail) => console.error(`[views] ${message}:`, detail instanceof Error ? detail.message : (detail ?? "")));
  // Views' changes wait for typing or a drag to pause before they're saved and sent: the app's
  // window going out of sight or losing focus saves and sends them at once.
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void sync.flush();
    });
  if (typeof window !== "undefined") window.addEventListener("blur", () => void sync.flush());
  const remotes = new WeakMap<ViewStorageBackend, ViewStorageRemote>();
  const remoteFor = (client: ViewStorageBackend): ViewStorageRemote => {
    let remote = remotes.get(client);
    if (!remote) remotes.set(client, (remote = backendViewStorageRemote(client)));
    return remote;
  };
  const identities = identityIndex();
  /** Which conversation each message's views were last bound to, so a new message doesn't rebind the others. */
  const bound = new WeakMap<readonly ViewToolEvent[], string>();
  /** Every version of each view the conversations carry, the restores made here, and what's being previewed. */
  const history = new ViewHistory();
  /** The signed-in account's backend: views' storage syncs through it, and restores reach the other devices through it. */
  let backend: DesktopViewsBackend | null = null;
  const liveData = new ViewLiveDataSync((message, detail) => console.error(`[views] ${message}:`, detail instanceof Error ? detail.message : (detail ?? "")));

  /**
   * New live data for a view whose file is here goes into its `<slug>.data.json` (the file watch
   * then swaps the running view's data, and an agent reading the file sees it), unless the file was
   * edited here after it and since live data last went in.
   */
  const landLiveData = (entry: Entry, live: TimedViewData) => {
    const path = dataPathFor(entry.filePath);
    let mtime = 0;
    let current: unknown;
    let readable = false;
    try {
      mtime = statSync(path).mtimeMs;
      current = JSON.parse(readFileSync(path, "utf8"));
      readable = true;
    } catch {
      // No data file yet, or a half-written one: live data fills it.
    }
    if (readable && sameViewData(current, live.data)) return;
    const editedSince = mtime > entry.liveWrittenAt + 1;
    if (editedSince && mtime > live.at) return;
    try {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(live.data, null, 2));
      // The file carries the data's own time, so the next comparison weighs like against like.
      const at = live.at > 0 ? live.at / 1000 : Date.now() / 1000;
      utimesSync(tmp, at, at);
      renameSync(tmp, path);
      entry.liveWrittenAt = statSync(path).mtimeMs;
    } catch (error) {
      console.error(`[views] couldn't write live data for ${basename(entry.filePath)}:`, error);
    }
  };

  /** Follows the account's live data for an entry's view (named by its synced id). */
  const watchLive = (entry: Entry) => {
    entry.liveOff?.();
    entry.liveOff = null;
    entry.live = null;
    if (!entry.viewId || entry.preview !== undefined || isInlineViewPath(entry.filePath)) return;
    entry.live = liveData.current(entry.viewId);
    entry.liveOff = liveData.watch(entry.viewId, (live) => {
      entry.live = live;
      if (entry.remote) readRemote(entry);
      else if (live) landLiveData(entry, live);
    });
  };
  /** Restores from elsewhere already put into their files here. */
  const landed = new Set<string>();

  /** Moves an open view onto its synced storage (its old storage comes along as the seed). */
  const bind = (entry: Entry, viewId: string) => {
    if (entry.viewId === viewId) return;
    entry.viewId = viewId;
    const filePath = entry.filePath;
    void entry.storage.move(sync.storage(viewId, async () => readLegacy(filePath)));
    watchLive(entry);
  };
  const vm = engineVm(engine, on);
  /**
   * The engine's runs for one entry: a start the engine doesn't answer in time is logged and put in
   * the view's status, so the `view` tool reports it rather than a bare timeout.
   */
  const vmFor = (entry: () => Entry | null): ViewVm => ({
    async start(program, input, events, limits) {
      const began = performance.now();
      let late = false;
      const name = () => basename(entry()?.filePath ?? "view");
      const timer = nativeSetTimeout(() => {
        late = true;
        console.error(`[views] ${name()}: Stella's engine hasn't started it after ${ENGINE_START_WARN_MS / 1000} s (no answer to views.start)`);
        const current = entry();
        if (!current) return;
        current.waiting = `Stella's window engine didn't start it (no answer in ${ENGINE_START_WARN_MS / 1000} s)`;
        current.status?.write(current.session.current);
      }, ENGINE_START_WARN_MS);
      try {
        return await vm.start(program, input, events, limits);
      } catch (error) {
        console.error(`[views] ${name()}: the engine couldn't start it:`, error instanceof Error ? error.message : error);
        throw error;
      } finally {
        nativeClearTimeout(timer);
        const current = entry();
        if (late) console.error(`[views] ${name()}: the engine started it after ${Math.round(performance.now() - began)} ms`);
        if (current?.waiting) {
          current.waiting = null;
          current.status?.write(current.session.current);
        }
      }
    },
  });
  const noticeListeners = new Set<(notice: ViewNotice) => void>();
  const helpers = createViewHelpers(dataDir);
  const remoteCalls = remoteHelperCalls(helpers, dataDir);
  let remoteHelpers: RemoteHelpers | null = null;
  /** A local view of this computer's: not a reply's block, a preview, or a view from elsewhere. */
  const isLocalFile = (entry: Entry): boolean => !entry.remote && entry.preview === undefined && !isInlineViewPath(entry.filePath) && isLocalViewFile(entry.filePath);
  /** A desktop App of this computer's: a local view with a helper beside it that Stella saved here, unchanged since (helpers.has). */
  const isLocalApp = (entry: Entry): boolean => isLocalFile(entry) && helpers.has(entry.filePath);
  /**
   * Holds the helper of an App open in a full surface. Checked again when the App's source changes and when
   * it asks for its helper, so an App that was open before it had one (an edit that added it) gets it too.
   */
  const holdHelper = (entry: Entry) => {
    if (!entry.appSurfaces || entry.helperHold || !isLocalApp(entry)) return;
    entry.helperHold = helpers.hold(entry.filePath);
  };
  const files = viewFileStore();
  const media = viewMediaCapabilities(files, { dataDir, drive: () => (backend && "call" in backend ? (backend as unknown as ViewDriveClient) : null) });
  const folders = viewFolderCapabilities(engine, files, {
    dataDir,
    scratchDir: viewScratchDir(dataDir, "held"),
    // A view's folders are kept for its own file; a preview of an older version, or a reply's block, holds none.
    keyOf: (viewId) => {
      const entry = entriesBySessionId.get(viewId);
      return entry && entry.preview === undefined && !isInlineViewPath(entry.filePath) ? entry.filePath : null;
    },
  });
  const caps = withRemoteHelpers(capabilities(engine, (viewId, kind) => {
    const entry = entriesBySessionId.get(viewId);
    if (entry) for (const listener of noticeListeners) listener({ filePath: entry.filePath, kind });
  }, () => (backend && "call" in backend ? (backend as unknown as ViewDriveClient) : null), {
    fileOf: (viewId) => {
      const entry = entriesBySessionId.get(viewId);
      return entry && isLocalApp(entry) ? entry.filePath : null;
    },
    refusal: (viewId) => {
      const entry = entriesBySessionId.get(viewId);
      return entry && isLocalFile(entry) ? helpers.refusal(entry.filePath) : null;
    },
    helpers,
    claim: (viewId) => {
      const entry = entriesBySessionId.get(viewId);
      if (entry) holdHelper(entry);
    },
  }, files, { ...folders, ...media.capabilities }), {
    // An App saved on another computer reaches its helper there; one whose file is here keeps answering as before.
    appOf: (viewId) => {
      const entry = entriesBySessionId.get(viewId);
      if (!entry || entry.preview !== undefined || isInlineViewPath(entry.filePath)) return null;
      return { filePath: entry.filePath, conversationId: history.conversationOf(entry.filePath) };
    },
    here: (viewId) => {
      const entry = entriesBySessionId.get(viewId);
      return entry ? isLocalFile(entry) : false;
    },
    remote: () => remoteHelpers,
  });
  const now = () => performance.now();
  const requestFrame = displayFrameClock(engine, on, now);

  const readRemote = (entry: Entry) => {
    if (entry.preview !== undefined) {
      if (entry.lastSource === entry.preview) return;
      entry.lastSource = entry.preview;
      void entry.session.load(entry.preview, "preview.view.tsx");
      return;
    }
    // Not offered yet: the chat hands each conversation's views over as it renders.
    const view = known.get(entry.filePath);
    if (!view) return;
    const next = remoteViewData(view, entry.live);
    const data = next === null ? null : JSON.stringify(next.data);
    if (data !== entry.lastData) {
      entry.lastData = data;
      entry.session.setData(next?.data ?? null);
    }
    if (view.source === entry.lastSource) return;
    entry.lastSource = view.source;
    entry.sourceHash = viewSourceHash(view.source);
    void entry.session.load(view.source, basename(entry.filePath), { freshIfStateBreaks: view.by?.kind === "restore" });
  };

  const readSource = (entry: Entry, prefetchedSource?: string | null, skipRemember = false) => {
    if (entry.remote) {
      if (entry.preview !== undefined || !isLocalViewFile(entry.filePath)) return readRemote(entry);
      entry.remote = false;
      watchFile(entry);
      readData(entry);
    }
    let source: string;
    if (typeof prefetchedSource === "string") {
      source = prefetchedSource;
    } else {
      try {
        source = readFileSync(entry.filePath, "utf8");
      } catch (error) {
        const gone = (error as NodeJS.ErrnoException).code === "ENOENT";
        if (gone && known.has(entry.filePath)) {
          entry.remote = true;
          return readRemote(entry);
        }
        entry.lastSource = null;
        entry.session.report("file", gone ? "The view's file is gone." : `Can't read the view: ${(error as Error).message}`);
        return;
      }
    }
    if (source === entry.lastSource) return;
    entry.lastSource = source;
    entry.sourceHash = viewSourceHash(source);
    // Picked up: the `view` tool can tell this from a host that never saw the file.
    entry.status?.picked(entry.session.current);
    if (entry.viewId && !skipRemember) identities.remember(entry.filePath, entry.viewId, source);
    const latest = history.latest(entry.filePath);
    const restoring = entry.restoring === source || (latest?.by.kind === "restore" && latest.source === source);
    entry.restoring = undefined;
    void entry.session.load(source, basename(entry.filePath), { freshIfStateBreaks: restoring });
    holdHelper(entry);
  };

  const readData = (entry: Entry) => {
    const path = dataPathFor(entry.filePath);
    let text: string | null = null;
    try {
      text = existsSync(path) ? readFileSync(path, "utf8") : null;
    } catch {
      text = null;
    }
    if (text === entry.lastData) return;
    entry.lastData = text;
    if (text === null) return entry.session.setData(null);
    try {
      entry.session.setData(JSON.parse(text));
    } catch {
      // A half-written data file: the next write event reads it again.
    }
  };

  const open = (filePath: string, theme: ViewTheme, viewport?: { width: number; height: number }): Entry => {
    const existing = entries.get(filePath);
    if (existing) {
      if (existing.closeTimer) clearTimeout(existing.closeTimer);
      existing.closeTimer = null;
      return existing;
    }
    const inline = isInlineViewPath(filePath);
    const remote = inline || !isLocalViewFile(filePath);
    const named = inline ? null : viewIdentityFromPath(filePath);
    const liveNow = named && !elsewhere.has(filePath) ? liveData.current(`${named.conversationId}/${named.slug}`) : null;
    let data: unknown = remote ? (remoteViewData(known.get(filePath), liveNow)?.data ?? null) : null;
    let rawDataText: string | null = null;
    if (!remote) {
      try {
        const path = dataPathFor(filePath);
        if (existsSync(path)) {
          rawDataText = readFileSync(path, "utf8");
          data = JSON.parse(rawDataText);
        }
      } catch {
        rawDataText = null;
        data = null;
      }
    }
    let source: string | null = null;
    if (!remote) {
      try {
        source = readFileSync(filePath, "utf8");
      } catch {
        source = null;
      }
    }
    const viewId = inline ? inlineViewStorageId(filePath) : identities.lookup(filePath, source);
    const storage = new MovableViewStorage(viewId ? sync.storage(viewId, async () => readLegacy(filePath)) : fileStorage(filePath));
    if (viewId && !inline) identities.remember(filePath, viewId, source);
    let self: Entry | null = null;
    const session = new ViewSession({
      id: hash(filePath),
      title: titleFor(filePath),
      vm: vmFor(() => (self && entries.get(filePath) === self ? self : null)),
      features: FEATURES,
      storage,
      capabilities: caps,
      // A reply's ```view block only draws and answers presses (@stella/views/call-policy).
      inline,
      theme,
      data,
      ...(viewport ? { viewport } : {}),
      requestFrame,
      now,
      onLog: (log) => {
        if (process.env.STELLA_VIEWS_LOG === "1" || log.level === "error") console.error(`[view ${basename(filePath)}] ${log.level}: ${log.text}`);
      },
    });
    const lastData = !remote ? rawDataText : data === null ? null : JSON.stringify(data);
    const entry: Entry = { session, filePath, storage, viewId, unwatch: null, refs: 0, shown: 0, closeTimer: null, fullCloseAt: 0, lastSource: null, lastData, sourceHash: "", remote, live: null, liveOff: null, liveWrittenAt: 0 };
    self = entry;
    session.setVisible(false);
    // Ephemeral inline ```view blocks have no file on disk and no `view` tool polling their status file.
    if (!inline) {
      const status = statusWriter(entry);
      entry.status = status;
      session.subscribe(status.write, { passive: true });
    }
    if (process.env.STELLA_VIEWS_LOG === "1") {
      let seen = { first: null as number | null, swap: null as number | null, problem: null as string | null };
      session.subscribe((s) => {
        if (s.firstRenderMs !== seen.first && s.firstRenderMs !== null) console.error(`[views] ${basename(filePath)} first tree in ${s.firstRenderMs.toFixed(2)} ms`);
        if (s.swapMs !== seen.swap && s.swapMs !== null) console.error(`[views] ${basename(filePath)} new source to tree in ${s.swapMs.toFixed(2)} ms`);
        if (s.problem && s.problem.message !== seen.problem) console.error(`[views] ${basename(filePath)} ${s.problem.phase}: ${s.problem.message}`);
        seen = { first: s.firstRenderMs, swap: s.swapMs, problem: s.problem?.message ?? null };
      }, { passive: true });
    }
    entries.set(filePath, entry);
    entriesBySessionId.set(session.id, entry);
    if (!remote) watchFile(entry);
    watchLive(entry);
    readSource(entry, source, true);
    return entry;
  };

  /** Reads an open view's file and data file again shortly (both watchers below may report one change). */
  function touch(entry: Entry) {
    if (entry.touchTimer) clearTimeout(entry.touchTimer);
    entry.touchTimer = setTimeout(() => {
      entry.touchTimer = null;
      if (entries.get(entry.filePath) !== entry) return;
      readSource(entry);
      if (!entry.remote) readData(entry);
    }, 2);
  }

  /** Follows edits to the view's file and its data file, once the file is on this computer. */
  function watchFile(entry: Entry) {
    if (entry.unwatch) return;
    const names = new Set([basename(entry.filePath), basename(dataPathFor(entry.filePath))]);
    // Null: its folder was deleted and made again, so both files may be new.
    entry.unwatch = watchDir(dirname(entry.filePath), (_event, name) => {
      if (name === null || names.has(name)) touch(entry);
    });
  }

  const close = (filePath: string) => {
    const entry = entries.get(filePath);
    if (!entry) return;
    entry.unwatch?.();
    entry.unwatch = null;
    if (entry.touchTimer) clearTimeout(entry.touchTimer);
    entry.liveOff?.();
    const hold = entry.helperHold;
    if (hold) {
      entry.helperHold = null;
      hold();
    }
    // A recording the view left running stops with it.
    media.closeView(entry.session.id);
    entry.session.dispose();
    entries.delete(filePath);
    if (entriesBySessionId.get(entry.session.id) === entry) entriesBySessionId.delete(entry.session.id);
    if (entry.preview === undefined) helpers.forget(filePath);
    if (entry.preview === undefined && !isInlineViewPath(filePath)) rmSync(viewStatusPath(filePath), { force: true });
  };

  /**
   * An older version, run beside the live view so the user can look at it: it starts from the
   * view's saved values and data as they are now, and what it changes stays with the preview.
   */
  const openPreview = (filePath: string, version: ViewVersion, theme: ViewTheme): Entry => {
    const key = viewPreviewKey(filePath, version.id);
    const existing = entries.get(key);
    if (existing) {
      if (existing.closeTimer) clearTimeout(existing.closeTimer);
      existing.closeTimer = null;
      return existing;
    }
    const live = entries.get(filePath);
    let data: unknown = known.get(filePath)?.data ?? null;
    try {
      if (live?.lastData) data = JSON.parse(live.lastData);
    } catch {
      // The live view's data is half-written: the conversation's copy.
    }
    const storage = new MovableViewStorage(previewStorage(live?.storage ?? null));
    const session = new ViewSession({ id: hash(key), title: version.title, vm, features: FEATURES, storage, capabilities: caps, theme, data, requestFrame, now });
    const entry: Entry = { session, filePath: key, storage, viewId: null, unwatch: null, refs: 0, shown: 0, closeTimer: null, fullCloseAt: 0, lastSource: null, lastData: null, sourceHash: "", remote: true, preview: version.source, live: null, liveOff: null, liveWrittenAt: 0 };
    session.setVisible(false);
    entries.set(key, entry);
    entriesBySessionId.set(session.id, entry);
    readSource(entry);
    return entry;
  };

  /** Puts a restore into the view's file here, when the file is here (every surface then swaps to it). */
  /** This computer's file of the view at `filePath` (itself, or the file a cloud Drive copy of it mirrors), or null. */
  const localFileOf = (filePath: string): string | null => {
    if (isLocalViewFile(filePath)) return filePath;
    const named = viewIdentityFromPath(filePath);
    if (!named) return null;
    const local = join(dataDir(), ...conversationViewRelPath(named.conversationId, named.slug).split("/"));
    return isLocalViewFile(local) ? local : null;
  };

  const landRestore = async (version: ViewVersion) => {
    const filePath = version.by.kind === "restore" ? localFileOf(version.filePath) : null;
    if (!filePath || version.by.kind !== "restore") return;
    const entry = entries.get(filePath);
    if (entry) entry.restoring = version.source;
    const outcome = await applyViewRestore(dataDir(), { filePath, source: version.source, createdAt: version.createdAt, restoredFrom: version.by.from });
    if (entry && outcome === "written") readSource(entry);
  };

  // A view the agent's `view` tool writes runs here at once, before its chat card exists: the
  // card mounts with the tool's result, and the tool waits for this run's first render to say
  // whether the view works. The card then joins the run already going.
  let lastTheme: ViewTheme = { dark: true, accent: "#3b82f6", platform: "desktop" };
  const outputs = join(dataDir(), "outputs", "views");
  const preOpen = (name: string) => {
    // A data file: the open view it belongs to reads it.
    if (name.endsWith(".data.json")) {
      const stem = join(outputs, name.slice(0, -".data.json".length));
      for (const ext of ["tsx", "ts", "jsx", "js"]) {
        const entry = entries.get(`${stem}.view.${ext}`);
        if (entry && !entry.remote) touch(entry);
      }
      return;
    }
    if (!isViewPath(name)) return;
    // `<slug>.view.tsx` (a view from before chats had folders), or `<conversation>/<slug>.view.tsx`.
    const filePath = join(outputs, name);
    const running = entries.get(filePath);
    if (running) {
      // Its own watch reports this too; this one also covers its folder made again since it opened.
      if (running.remote) readSource(running);
      else if (running.preview === undefined) touch(running);
      return;
    }
    if (!existsSync(filePath)) return;
    const entry = open(filePath, lastTheme, CARD_VIEWPORT);
    entry.fullCloseAt = Math.max(entry.fullCloseAt, Date.now() + KEEP_ALIVE_MS);
    if (entry.refs === 0 && !entry.closeTimer) {
      entry.closeTimer = setTimeout(() => close(filePath), KEEP_ALIVE_MS);
      entry.closeTimer.unref?.();
    }
  };
  /**
   * The views in the views folder saved in the last half minute (a `view` call waits seconds for its
   * view to run), relative to it: what landed while the folder was gone and its watch not yet back.
   */
  const recentlySaved = (dir: string): string[] => {
    let names: string[] = [];
    try {
      names = readdirSync(dir, { recursive: true }) as string[];
    } catch {
      return [];
    }
    const since = Date.now() - 30_000;
    return names.filter((rel) => {
      if (!isViewPath(rel)) return false;
      try {
        return statSync(join(dir, rel)).mtimeMs >= since;
      } catch {
        return false;
      }
    });
  };
  /** The marker that tells the `view` tool a views host runs here (and draws pictures): written at start, and again if a temp cleaner removed it. */
  const writeMarker = () => {
    const marker = viewHostMarkerPath(dataDir());
    mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
    writeFileSync(marker, JSON.stringify({ pid: process.pid, dataDir: dataDir(), at: Date.now() } satisfies ViewHostMarker));
  };
  let outputsWatcher: (() => void) | null = null;
  try {
    mkdirSync(outputs, { recursive: true });
    outputsWatcher = watchDir(
      outputs,
      (_event, name) => {
        // The views folder made again: the open views in it read their files again (one that ran from the
        // conversation's copy runs its file now), and views saved while it was unwatched open as new ones do.
        if (name === null) {
          for (const entry of [...entries.values()]) {
            if (!entry.filePath.startsWith(outputs + sep) || entry.preview !== undefined) continue;
            if (entry.remote) readSource(entry);
            else touch(entry);
          }
          for (const rel of recentlySaved(outputs)) {
            try {
              preOpen(rel);
            } catch (error) {
              console.error(`[views] couldn't open ${rel}:`, error);
            }
          }
          return;
        }
        try {
          preOpen(name);
        } catch (error) {
          console.error(`[views] couldn't open ${name}:`, error);
        }
      },
      { recursive: true },
    );
    writeMarker();
    process.once("exit", () => rmSync(viewHostMarkerPath(dataDir()), { force: true }));
  } catch (error) {
    console.error(`[views] can't watch ${outputs}:`, error);
  }

  // Pictures of views for the `view` tool: the app's window draws each one (ui/views/ViewShots.tsx).
  const shots = createViewShots(dataDir(), () => {
    try {
      writeMarker();
    } catch (error) {
      console.error("[views] couldn't write the views host marker again:", error);
    }
  });

  const withEntry = (filePath: string, fn: (entry: Entry) => void) => {
    const entry = entries.get(filePath);
    if (entry) fn(entry);
  };

  const attach = (entry: Entry, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void, keepAliveMs: number, initiallyShown = true, isStill = false): ViewRelease => {
    if (entry.closeTimer) clearTimeout(entry.closeTimer);
    entry.closeTimer = null;
    entry.refs += 1;
    entry.session.setTheme(theme);
    const off = entry.session.subscribe(listener);
    listener(entry.session.current);
    let released = false;
    let shown = false;
    const setShown = (next: boolean) => {
      if (released || next === shown) return;
      shown = next;
      entry.shown += next ? 1 : -1;
      entry.session.setVisible(entry.shown > 0);
    };
    if (initiallyShown) setShown(true);
    const release = () => {
      if (released) return;
      setShown(false);
      released = true;
      off();
      entry.refs -= 1;
      const nowMs = Date.now();
      if (!isStill) entry.fullCloseAt = Math.max(entry.fullCloseAt, nowMs + keepAliveMs);
      if (entry.refs > 0) return;
      // Nothing shows it: a recording it runs stops now, not when the view closes later.
      media.stopView(entry.session.id);
      const delayMs = Math.max(0, Math.max(nowMs + keepAliveMs, entry.fullCloseAt) - nowMs);
      entry.closeTimer = setTimeout(() => close(entry.filePath), delayMs);
      entry.closeTimer.unref?.();
    };
    return Object.assign(release, { setShown });
  };

  /** Makes `target` the view's newest version again, as a new version (so it can be undone too), on every device. */
  const restore = async (filePath: string, versionId: string): Promise<{ restored: boolean; shared: boolean; error?: string }> => {
    const target = history.find(filePath, versionId);
    if (!target) return { restored: false, shared: false, error: "That version isn't in this conversation any more." };
    const latest = history.latest(filePath);
    const conversationId = history.conversationOf(filePath);
    const args = restoreCardArgs(target, latest, conversationId ?? "", Date.now());
    const version = restoredVersion(args);
    history.addPending(version);
    history.setPreview(filePath, null);
    landed.add(version.id);
    if (localFileOf(filePath)) {
      await landRestore(version);
    } else {
      const prior = known.get(filePath);
      known.set(filePath, { filePath, slug: args.slug, title: args.title, source: args.source, createdAt: args.createdAt, by: version.by, ...(prior?.data !== undefined ? { data: prior.data, ...(prior.dataAt !== undefined ? { dataAt: prior.dataAt } : {}) } : {}) });
      const entry = entries.get(filePath);
      if (entry) readSource(entry);
    }
    if (!conversationId || !backend?.call) return { restored: true, shared: false };
    try {
      const { posted } = await backend.call("conversations.publishView", args);
      return { restored: true, shared: posted };
    } catch (error) {
      console.error("[views] couldn't publish a restore:", error);
      return { restored: true, shared: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  return {
    isViewPath,
    /** Opens (or shares) the view at `filePath` and calls `listener` with each snapshot; returns the release. */
    subscribe(filePath: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void, options?: { app?: boolean; shown?: boolean; still?: boolean }): ViewRelease {
      lastTheme = theme;
      const entry = open(filePath, theme);
      const isStill = Boolean(options?.still);
      const release = attach(entry, theme, listener, isStill ? STILL_KEEP_ALIVE_MS : KEEP_ALIVE_MS, options?.shown ?? true, isStill);
      // The App open in a full surface (not the chat's still card): its local helper runs while it is.
      if (!options?.app || entry.preview !== undefined) return release;
      entry.appSurfaces = (entry.appSurfaces ?? 0) + 1;
      holdHelper(entry);
      let released = false;
      return Object.assign(
        () => {
          if (!released) {
            released = true;
            entry.appSurfaces = (entry.appSurfaces ?? 1) - 1;
            const letGo = entry.appSurfaces === 0 ? entry.helperHold : null;
            if (letGo) {
              entry.helperHold = null;
              letGo();
            }
          }
          release();
        },
        { setShown: release.setShown },
      );
    },
    /** A local desktop App's helper: its state, port, PID and last output lines (null when it has none running here). */
    helperStatus: (filePath: string) => helpers.status(filePath),
    /** A call to an App's helper here from another of the person's devices (`helper.fetch`). */
    helperFetch: (params: Record<string, unknown>) => remoteCalls.fetch(params),
    /** How this computer's Apps reach helpers on the person's other computers (from the UI, null while signed out). */
    connectRemoteHelpers(next: RemoteHelpers | null) {
      remoteHelpers = next;
    },
    /** The view's versions, oldest first (what the conversation carries, and restores made here). */
    history: (filePath: string): readonly ViewVersion[] => history.versions(filePath),
    /** The older version the view's surfaces show instead of the live one, or null. */
    previewing: (filePath: string): ViewVersion | null => history.preview(filePath),
    /** Shows an older version on every surface of the view (null goes back to the live one). */
    setPreview: (filePath: string, versionId: string | null) => history.setPreview(filePath, versionId),
    /** Calls `listener` with each file whose history or preview changed; returns the release. */
    onHistory: (listener: (filePath: string) => void): (() => void) => history.subscribe(listener),
    /** Runs an older version beside the live one (key `viewPreviewKey`, for dispatch and the rest); returns the release. */
    subscribePreview(filePath: string, versionId: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void): ViewRelease {
      const version = history.find(filePath, versionId);
      if (!version) {
        listener({ status: "failed", tree: null, rev: 0, problem: { phase: "history", message: "That version isn't in this conversation any more." }, keys: [], firstRenderMs: null, swapMs: null });
        return () => undefined;
      }
      return attach(openPreview(filePath, version, theme), theme, listener, 5_000, true, true);
    },
    restore,
    subscribeCanvas(filePath: string, canvasId: number, listener: ViewCanvasListener): () => void {
      const entry = entries.get(filePath);
      return entry ? entry.session.subscribeCanvas(canvasId, listener) : () => undefined;
    },
    snapshot: (filePath: string): ViewSnapshot | null => entries.get(filePath)?.session.current ?? null,
    /** Whether a surface (the panel, a card taking its still) shows the view now. */
    isShown: (filePath: string): boolean => (entries.get(filePath)?.shown ?? 0) > 0,
    /** The window that draws pictures of views for the `view` tool takes each request here; returns the release. */
    onShot: (listener: (job: ViewShotJob) => void): (() => void) => shots.onRequest(listener),
    /** What that window drew for a request (or why it couldn't). */
    finishShot: (id: string, drawn: DrawnViewShot): Promise<void> => shots.finish(id, drawn),
    dispatch: (filePath: string, handler: number, value?: unknown, opts?: ViewDispatchOptions) => withEntry(filePath, (e) => e.session.dispatch(handler, value, opts)),
    key: (filePath: string, chord: string) => withEntry(filePath, (e) => e.session.key(chord)),
    /** A call from an HTML view's page (its `window.stella`), answered by the view's session. */
    call: async (filePath: string, method: string, args: unknown[], progress?: (value: unknown) => void): Promise<unknown> => {
      const entry = entries.get(filePath);
      if (!entry) throw new Error("This view isn't open.");
      return await entry.session.call(method as ViewCallMethod, args, progress);
    },
    /** The person pressed something in an HTML view's page (seen by the renderer, not reported by the page). */
    press: (filePath: string) => withEntry(filePath, (e) => e.session.press()),
    viewport: (filePath: string, width: number, height: number) => withEntry(filePath, (e) => e.session.setViewport(width, height)),
    theme: (filePath: string, theme: ViewTheme) => withEntry(filePath, (e) => e.session.setTheme(theme)),
    restart: (filePath: string) => withEntry(filePath, (e) => void e.session.restart()),
    logs: (filePath: string) => entries.get(filePath)?.session.logs.slice() ?? [],
    /**
     * The views a conversation carries (its `view` tool calls and tasks' view cards): a view whose
     * file isn't on this computer runs the newest of them, and swaps when a newer one arrives; and
     * each file learns which synced view it is, `<conversationId>/<slug>`, so its storage follows it
     * across devices.
     */
    offerMessages(messages: readonly Message[], conversationId?: string | null) {
      const len = messages.length;
      const tail = len > 0 ? messages[len - 1] : undefined;
      if (messages === lastOfferedMessages && len === lastOfferedLength && tail === lastOfferedTail && conversationId === lastOfferedConversation) return;
      lastOfferedMessages = messages;
      lastOfferedLength = len;
      lastOfferedTail = tail;
      lastOfferedConversation = conversationId;
      history.offerMessages(messages, conversationId);
      const onComputer = isRemoteConversationId(conversationId);
      for (const message of messages) {
        const events = message.toolEvents;
        if (!events?.length || emptyEvents.has(events)) continue;
        let views = scanned.get(events);
        if (!views) {
          views = latestConversationViews(events);
          if (views.size === 0) {
            emptyEvents.add(events);
            continue;
          }
          scanned.set(events, views);
        }
        for (const view of views.values()) {
          if (!viewOwnedBy(view, conversationId)) continue;
          if (onComputer) elsewhere.add(view.filePath);
          const previous = known.get(view.filePath);
          if (previous && (!supersedesConversationView(view, previous) || (previous.source === view.source && previous.data === view.data && previous.problems === view.problems))) continue;
          known.set(view.filePath, view);
          const entry = entries.get(view.filePath);
          if (entry?.remote) readSource(entry);
          // A restore made on another device: the file here takes it (unless it was written since).
          const latest = history.latest(view.filePath);
          if (latest?.by.kind === "restore" && !landed.has(latest.id)) {
            landed.add(latest.id);
            void landRestore(latest).catch((error: unknown) => console.error("[views] couldn't restore the view's file:", error));
          }
        }
        if (!conversationId || bound.get(events) === conversationId) continue;
        bound.set(events, conversationId);
        for (const view of views.values()) {
          if (!viewOwnedBy(view, conversationId)) continue;
          // A view in a chat's own folder is named by its path; an older one learns its id from the chat,
          // as does one in a paired computer's chat, by the chat's id here (its storage and data are there).
          const fromChat = syncedViewId(conversationId, view.slug ?? viewSlugFromPath(view.filePath));
          const viewId = isRemoteConversationId(conversationId) ? fromChat : (viewIdFromPath(view.filePath) ?? fromChat);
          if (!viewId) continue;
          const entry = entries.get(view.filePath);
          identities.remember(view.filePath, viewId, entry?.lastSource ?? view.source);
          if (entry) bind(entry, viewId);
        }
      }
    },
    /**
     * The signed-in account (`account`, e.g. `account:<userId>`) and its backend, which views'
     * storage syncs and restores publish through; a null client while signed out. Each account
     * keeps its own copy of every view's storage: after a switch, open views move onto the new account's.
     */
    connectBackend(client: DesktopViewsBackend | null, account?: string | null) {
      backend = client;
      const claimer = client && "call" in client && typeof account === "string" ? (client as unknown as { call(name: string, args: unknown): Promise<unknown> }) : null;
      remoteCalls.claimFor(claimer, () => {
        const id = (mainContext()?.state as { deviceId?: unknown } | undefined)?.deviceId;
        return typeof id === "string" && id ? id : null;
      });
      liveData.connect(client && account !== null ? client : null);
      const remote = client ? remoteFor(client) : null;
      if (account === undefined) return sync.setRemote(remote);
      if (!sync.connect(client ? account : null, remote)) return;
      for (const entry of entries.values()) {
        if (!entry.viewId) continue;
        const filePath = entry.filePath;
        void entry.storage.move(sync.storage(entry.viewId, async () => readLegacy(filePath)));
      }
    },
    /** Which synced view the file is, and whether everything changed here reached the server. */
    syncState: (filePath: string): { viewId: string | null; account: string | null; connected: boolean; synced: boolean } | null => {
      const entry = entries.get(filePath);
      if (!entry) return null;
      const target = entry.storage.target as { synced?: boolean; account?: string | null };
      return { viewId: entry.viewId, account: target.account ?? null, connected: sync.connected, synced: target.synced ?? true };
    },
    /** What a view's capabilities did that its surfaces should say (a share copied); returns the release. */
    onNotice(listener: (notice: ViewNotice) => void): () => void {
      noticeListeners.add(listener);
      return () => noticeListeners.delete(listener);
    },
    /** Loads a source without a file (the gallery, previews of a view an agent is writing). */
    reload: (filePath: string) => withEntry(filePath, (e) => {
      e.lastSource = null;
      readSource(e);
    }),
    /** Tears down all view sessions, watchers, frame clock and helpers for a clean host swap. */
    dispose() {
      try { outputsWatcher?.(); } catch {}
      shots.dispose();
      remoteCalls.dispose();
      // Its helpers go with it (a live host swap): the next views host starts its own for the Apps still open.
      helpers.stopAll();
      disposeImageWorker();
      outputsWatcher = null;
      requestFrame.dispose();
      for (const filePath of [...entries.keys()]) {
        const entry = entries.get(filePath);
        if (!entry) continue;
        if (entry.closeTimer) clearTimeout(entry.closeTimer);
        try { entry.unwatch?.(); } catch {}
        if (entry.touchTimer) clearTimeout(entry.touchTimer);
        try { entry.liveOff?.(); } catch {}
        entry.helperHold = null;
        try { media.closeView(entry.session.id); } catch {}
        try { entry.session.dispose(); } catch {}
        entries.delete(filePath);
      }
      entriesBySessionId.clear();
      noticeListeners.clear();
      liveData.connect(null);
      sync.connect(null, null);
    },
  };
}

export type ViewsHost = ReturnType<typeof createViewsHost>;

/** A View's `stella.send`: a turn on the chat the user has open, through the UI's own send bridge
 *  (desktop-ui's `useStellaSendMessageBridge`), as the Electron app's views send. */
function sendToChat(text: string, title: string): Promise<void> {
  const target = (globalThis as { window?: EventTarget }).window;
  if (!target) return Promise.reject(new Error("send needs Stella's chat, which isn't running here"));
  return new Promise((resolve, reject) => {
    const detail: StellaSendMessageDetail = {
      text,
      triggerKind: VIEW_SEND_TRIGGER,
      triggerSource: title,
      onResult: (accepted) => (accepted ? resolve() : reject(new Error("Stella's chat didn't take the message"))),
    };
    target.dispatchEvent(new CustomEvent(STELLA_SEND_MESSAGE_EVENT, { detail }));
  });
}
