import type { ViewIndexRecordArgs } from "@stella/contracts/backend/view-index";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, type Stats } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { ViewLiveDataSync, newestViewData, sameViewData, type TimedViewData, type ViewDataBackend } from "@stella/views/live-data";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { ViewSession, type ViewCanvasListener, type ViewCapabilities, type ViewRelease, type ViewRun, type ViewSnapshot, type ViewStorage, type ViewVm } from "@stella/views/session";
import type { ViewCallMethod, ViewMessage, ViewPost, ViewTheme } from "@stella/views/protocol";
import { VIEW_HEADS, VIEW_HEAD_PROBE, setViewCompileStore } from "@stella/views/compile";
import { createViewCompileStore, PRIVATE_SHOT_FILE } from "./compile-store";
import { hostWindows } from "../platform/browser-window";
import { VIEW_HOST_FEATURES } from "@stella/views/protocol";
import { latestConversationViews, supersedesConversationView, viewOwnedBy, type ConversationView, type ViewToolEvent } from "@stella/views/conversation";
import {
  VIEW_FILE_RE,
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
import { CATALOG_DATA_DIR_NAME, installedCatalogViewName } from "@stella/views/paths";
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
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";
import { t } from "../../main/services/i18n-service.js";

type Engine = typeof BridgeEngine;
type On = typeof BridgeOn;

const KEEP_ALIVE_MS = 60_000;
const STILL_KEEP_ALIVE_MS = 5_000;
const CARD_VIEWPORT = { width: 606, height: 460 };
const FRAME_FALLBACK_MS = 100;
const ENGINE_START_WARN_MS = 1500;
const FEATURES = [...VIEW_HOST_FEATURES];
const ENGINE_FEATURES = new Set((typeof process !== "undefined" ? (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "") : "").split(/[\s,]+/u).filter(Boolean));
const HAS_NATIVE_RAF = ENGINE_FEATURES.has("views-native-raf");
const HAS_DIRECT_CANVAS = ENGINE_FEATURES.has("views-direct-canvas");

export type EngineCanvasBinding = { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean };
const MEMO_CHECK = process.env.STELLA_VIEWS_MEMO_CHECK === "1";

export { isViewPath };

const dataDir = () => process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella");
const catalogDataDir = () => join(dataDir(), CATALOG_DATA_DIR_NAME);
const canonicalPaths = new Map<string, string>();
/** An installed Stella's catalog App path, as its copy in the data folder (catalog-launch.ts keeps it); any other path as is. */
const canonicalViewPath = (filePath: string): string => {
  const known = canonicalPaths.get(filePath);
  if (known !== undefined) return known;
  const name = installedCatalogViewName(filePath);
  const kept = name ? join(catalogDataDir(), name) : null;
  const canonical = kept && kept !== filePath && existsSync(kept) ? kept : filePath;
  if (canonicalPaths.size > 256) canonicalPaths.clear();
  canonicalPaths.set(filePath, canonical);
  return canonical;
};

const PRELUDE_PREWARM_MS = 400;

function enginePreludes(engine: Engine) {
  let supported = true;
  const registered = new Map<string, Promise<boolean>>();
  const cacheDir = join(dataDir(), "cache", "views");
  return {
    register(key: string, text: () => string): Promise<boolean> {
      if (!supported) return Promise.resolve(false);
      let done = registered.get(key);
      if (!done) {
        done = engine.views.prelude({ key, text: text(), probe: VIEW_HEAD_PROBE, cacheDir }).then(
          () => true,
          (error: unknown) => {
            if (/unknown command/u.test(error instanceof Error ? error.message : String(error))) supported = false;
            registered.delete(key);
            return false;
          },
        );
        registered.set(key, done);
      }
      return done;
    },
    forget(key: string) {
      registered.delete(key);
    },
  };
}

type EngineVmHooks = {
  isVisible?: () => boolean;
  onRunStarted?: (runId: string) => void;
  onRunEnded?: (runId: string) => void;
};

function engineVm(engine: Engine, on: On, preludes: ReturnType<typeof enginePreludes>) {
  let seq = 0;
  const startRun = async (id: string, program: string, input: unknown, limits: Parameters<ViewVm["start"]>[3], visible: boolean) => {
    const base = {
      id,
      input,
      sliceMs: limits.sliceMs,
      heapBytes: limits.heapBytes,
      preludeBytes: limits.preludeBytes,
      maxProgramBytes: limits.maxProgramBytes,
      ...(HAS_NATIVE_RAF ? { nativeRaf: true, visible } : {}),
    };
    const head = limits.head;
    if (head && head.length > 0 && head.length < program.length) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!(await preludes.register(head.key, () => program.slice(0, head.length)))) break;
        try {
          await engine.views.start({ ...base, prelude: head.key, program: program.slice(head.length) });
          return;
        } catch (error) {
          if (!/unknown prelude/u.test(error instanceof Error ? error.message : String(error))) throw error;
          preludes.forget(head.key);
        }
      }
    }
    await engine.views.start({ ...base, program });
  };
  return {
    async start(program: string, input: Parameters<ViewVm["start"]>[1], events: Parameters<ViewVm["start"]>[2], limits: Parameters<ViewVm["start"]>[3], hooks?: EngineVmHooks): Promise<ViewRun> {
      const id = `view-${++seq}-${Date.now().toString(36)}`;
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true;
        hooks?.onRunEnded?.(id);
      };
      const off = on("views", (event) => {
        if (event.id !== id) return;
        if (event.kind === "posts") events.posts((event.posts ?? []) as ViewPost[]);
        else if (event.kind === "warning") events.warning?.(event.message ?? "");
        else if (event.kind === "exit") {
          off();
          finish();
          events.exit({ kind: event.exit ?? "stopped", ...(event.message ? { message: event.message } : {}) });
        }
      });
      try {
        await startRun(id, program, input, limits, hooks?.isVisible?.() ?? false);
      } catch (error) {
        off();
        throw error;
      }
      hooks?.onRunStarted?.(id);
      const run: ViewRun = {
        deliver: (messages: ViewMessage[]) => engine.views.deliver(id, messages),
        pause: () => void engine.views.pause(id).catch(() => undefined),
        resume: () => void engine.views.resume(id).catch(() => undefined),
        stop: () => {
          off();
          finish();
          engine.views.stop(id);
          scheduleHostShrink();
        },
      };
      return run;
    },
  };
}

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

function displayFrameClock(engine: Engine, on: On, now: () => number) {
  let queue: Array<(time: number) => void> = [];
  let asked = false;
  let fallback: ReturnType<typeof setTimeout> | null = null;
  let grid: { anchor: number; period: number } | null = null;
  let last = -Infinity;
  const run = (time: number) => {
    asked = false;
    if (fallback) clearTimeout(fallback);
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
    fallback = setTimeout(() => run(now()), FRAME_FALLBACK_MS);
  };
  return Object.assign(request, {
    dispose() {
      offViewsFrame();
      if (fallback) clearTimeout(fallback);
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
    loadSync: () => ({ ...read() }),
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

const syncedDisk = (): ViewStorageDisk => {
  const fileFor = (viewId: string, account: string | null) =>
    join(dataDir(), "views", "synced", ...(account === null ? [] : [`a-${hash(account)}`]), `${viewId.split("/").pop()!.replace(/[^\w.-]+/gu, "_").slice(0, 60)}-${hash(viewId)}.json`);
  return {
    read: async (viewId, account) => normalizeViewStorageRecord(readJsonFile(fileFor(viewId, account))),
    readSync: (viewId, account) => normalizeViewStorageRecord(readJsonFile(fileFor(viewId, account))),
    write: async (viewId, record, account) => writeJsonFile(fileFor(viewId, account), record),
  };
};

const viewIdFromPath = (filePath: string): string | null => {
  const named = viewIdentityFromPath(filePath);
  return named ? syncedViewId(named.conversationId, named.slug) : null;
};

/** A catalog App's copy in the data folder keeps the view id it had at the install folder's path before release slots. */
const catalogIdentity = (byPath: Record<string, string>, filePath: string): string | null => {
  if (dirname(filePath) !== catalogDataDir()) return null;
  const name = basename(filePath);
  for (const [path, viewId] of Object.entries(byPath)) if (installedCatalogViewName(path) === name) return viewId;
  return null;
};

function identityIndex() {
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
      return byPath[filePath] ?? catalogIdentity(byPath, filePath) ?? (source ? (bySource[viewSourceHash(source)] ?? null) : null);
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

const ASK = { ...VIEW_ASK_LIMITS, perViewPerMinute: 10 } as const;
/** IP location is city-level at best. */
const IP_ACCURACY_M = 25_000;
const LOCATION_TTL_MS = 5 * 60_000;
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
  onOneShotDelta?(listener: (event: { streamId?: string; delta?: unknown }) => void): () => void;
};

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

export type ViewNotice = { filePath: string; kind: "copied" };

type LocalApps = {
  fileOf: (viewId: string) => string | null;
  refusal: (viewId: string) => string | null;
  helpers: ViewHelpers;
  claim: (viewId: string) => void;
};

const localAppOnly = (method: string) => `${method} works only in a desktop App with a local helper (the view tool's helper), on the computer it was made on`;

function capabilities(engine: Engine, notice: (viewId: string, kind: ViewNotice["kind"]) => void, drive: () => ViewDriveClient | null, apps: LocalApps, files: ViewFileStore, more: ViewCapabilities, pathOf: (viewId: string) => string | null): ViewCapabilities {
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
    send: async ([text, label], context) => {
      const message = string(text).trim();
      if (message) await sendToChat(message, context.title, pathOf(context.viewId), label);
    },
    ...viewFileCapabilities(engine, drive, files),
    ...more,
  };
}

type Entry = {
  session: ViewSession;
  filePath: string;
  storage: MovableViewStorage;
  viewId: string | null;
  unwatch: (() => void) | null;
  touchTimer?: ReturnType<typeof setTimeout> | null;
  refs: number;
  shown: number;
  closeTimer: ReturnType<typeof setTimeout> | null;
  fullCloseAt: number;
  lastSource: string | null;
  lastData: string | null;
  lastRemoteData?: unknown;
  sourceHash: string;
  remote: boolean;
  preview?: string;
  restoring?: string;
  live: TimedViewData | null;
  liveOff: (() => void) | null;
  liveWrittenAt: number;
  waiting?: string | null;
  status?: ReturnType<typeof statusWriter>;
  /** The person acted on the running view, so its run holds state a fresh one would not have. */
  used?: boolean;
  appSurfaces?: number;
  helperHold?: (() => void) | null;
  activeRunId?: string | null;
  boundCanvases?: Map<number, EngineCanvasBinding>;
};

const remoteViewData = (view: ConversationView | undefined, live: TimedViewData | null): TimedViewData | null =>
  newestViewData(view && view.data !== undefined ? { data: view.data, at: view.dataAt ?? view.createdAt } : null, live);

export type ViewIndexBackend = { call(name: "viewIndex.record", args: ViewIndexRecordArgs): Promise<unknown> };
export type DesktopViewsBackend = ViewStorageBackend & ViewDataBackend & Partial<ViewPublishBackend> & Partial<ViewIndexBackend>;

const isLocalViewFile = (filePath: string): boolean => isAbsolute(filePath) && existsSync(filePath) && !elsewhere.has(filePath);

const elsewhere = new Set<string>();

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
  let queued: Omit<ViewStatusFile, "at"> | null = null;
  let flushing = false;
  let seq = 0;
  const flushQueue = async () => {
    try {
      while (queued) {
        const next = queued;
        queued = null;
        const put = async () => {
          if (!ready) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
          ready = true;
          const tmp = `${file}.${process.pid}.${++seq}.tmp`;
          await writeFile(tmp, JSON.stringify({ ...next, at: Date.now() } satisfies ViewStatusFile));
          await rename(tmp, file);
        };
        try {
          try {
            await put();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !ready) throw error;
            ready = false;
            await put();
          }
          failed = false;
        } catch (error) {
          if (!failed) console.error(`[views] can't write the status of ${basename(entry.filePath)} (${file}):`, error instanceof Error ? error.message : error);
          failed = true;
        }
      }
    } finally {
      flushing = false;
      if (queued) {
        flushing = true;
        void flushQueue();
      }
    }
  };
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
    queued = status;
    if (!flushing) {
      flushing = true;
      void flushQueue();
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
  const appHidden = () => !hostWindows.all().some((w) => !w.isDestroyed() && w.isVisible());
  let parked = appHidden();
  const stopParking = hostWindows.subscribe(() => {
    if (parked === (parked = appHidden())) return;
    for (const entry of entries.values()) entry.session.setParked(parked);
  });
  const dropHibernateHold = registerHibernateHold({
    key: "views",
    blocker: () => {
      const used = [...entries.values()].filter((e) => e.used).length;
      return used ? `in use=${used}` : null;
    },
  });
  const entriesBySessionId = new Map<string, Entry>();
  const known = new Map<string, ConversationView>();
  /** The kind of views the chat has only a shortened copy of so far. */
  const cutKinds = new Map<string, ConversationView["kind"]>();
  let currentAccount: string | null | undefined = undefined;
  const indexedCacheTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const MAX_REPLACED_BACKUPS_PER_VIEW = 5;
  let replacedBackupSeq = 0;
  const backupReplacedSource = (filePath: string, oldStat: Stats | null): string => {
    const replacedDir = join(dataDir(), "views", "replaced");
    mkdirSync(replacedDir, { recursive: true });
    const rawName = basename(filePath);
    const ext = VIEW_FILE_RE.exec(rawName)?.[0] ?? "";
    const stem = (ext ? rawName.slice(0, -ext.length) : rawName).replace(/[^\w.-]+/gu, "_") || "view";
    const prefix = `${stem}--${hash(filePath)}--`;
    const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
    let backupPath = join(replacedDir, `${prefix}${stamp}${ext}`);
    if (existsSync(backupPath)) {
      const seq = String(++replacedBackupSeq).padStart(4, "0");
      backupPath = join(replacedDir, `${prefix}${stamp}~${seq}${ext}`);
    }
    copyFileSync(filePath, backupPath);
    if (oldStat) {
      try {
        utimesSync(backupPath, oldStat.atime, oldStat.mtime);
      } catch {
        // Preserving the replaced file's mtime is best-effort once the copy succeeded.
      }
    }
    try {
      const siblings = readdirSync(replacedDir)
        .filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes("--"))
        .sort();
      if (siblings.length > MAX_REPLACED_BACKUPS_PER_VIEW) {
        for (const old of siblings.slice(0, siblings.length - MAX_REPLACED_BACKUPS_PER_VIEW)) {
          try {
            rmSync(join(replacedDir, old), { force: true });
          } catch {
            // Best-effort pruning.
          }
        }
      }
    } catch {
      // Best-effort pruning.
    }
    return backupPath;
  };
  const indexedCacheRoot = (account: string | null | undefined) =>
    join(dataDir(), "cache", "views", "indexed", !account ? "local" : `a-${hash(account)}`);
  const writeAtomicJson = (file: string, value: unknown) => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file);
  };
  const persistIndexedCache = (view: ConversationView, viewId: string | null) => {
    const account = currentAccount ?? null;
    const prev = indexedCacheTimers.get(view.filePath);
    if (prev) clearTimeout(prev);
    const payload = {
      filePath: view.filePath,
      ...(viewId ? { viewId } : {}),
      ...(view.slug ? { slug: view.slug } : {}),
      ...(view.title ? { title: view.title } : {}),
      source: view.source,
      createdAt: view.createdAt,
      ...(view.kind ? { kind: view.kind } : {}),
      ...(view.data !== undefined ? { data: view.data, ...(view.dataAt !== undefined ? { dataAt: view.dataAt } : {}) } : {}),
    };
    const timer = setTimeout(() => {
      indexedCacheTimers.delete(view.filePath);
      if ((currentAccount ?? null) !== account) return;
      try {
        const root = indexedCacheRoot(account);
        writeAtomicJson(join(root, "by-path", `${hash(view.filePath)}.json`), payload);
        if (viewId) writeAtomicJson(join(root, "by-id", `${hash(viewId)}.json`), payload);
      } catch {
        // Cache write is best-effort.
      }
    }, 80);
    (timer as { unref?: () => void }).unref?.();
    indexedCacheTimers.set(view.filePath, timer);
  };
  const readIndexedCache = (filePath: string, viewId: string | null): ConversationView | null => {
    const root = indexedCacheRoot(currentAccount);
    const candidates = [join(root, "by-path", `${hash(filePath)}.json`)];
    if (viewId) candidates.push(join(root, "by-id", `${hash(viewId)}.json`));
    for (const file of candidates) {
      const parsed = readJsonFile(file) as Record<string, unknown> | null;
      if (!parsed || typeof parsed.source !== "string" || typeof parsed.createdAt !== "number") continue;
      return {
        filePath,
        ...(typeof parsed.slug === "string" ? { slug: parsed.slug } : {}),
        ...(typeof parsed.title === "string" ? { title: parsed.title } : {}),
        source: parsed.source,
        createdAt: parsed.createdAt,
        ...(parsed.kind === "view" || parsed.kind === "app" ? { kind: parsed.kind } : {}),
        ...(Object.prototype.hasOwnProperty.call(parsed, "data")
          ? { data: parsed.data, ...(typeof parsed.dataAt === "number" ? { dataAt: parsed.dataAt } : {}) }
          : {}),
      };
    }
    return null;
  };
  const seedRemoteKnown = (filePath: string, hintViewId?: string | null): ConversationView | null => {
    const named = viewIdentityFromPath(filePath);
    const cacheViewId = hintViewId ?? viewIdFromPath(filePath) ?? identities.lookup(filePath, null);
    const cached = readIndexedCache(filePath, cacheViewId);
    if (cached) {
      known.set(filePath, cached);
      return cached;
    }
    if (named && currentAccount) {
      const mirrorPath = join(outputs, named.conversationId, basename(filePath));
      const expectedId = syncedViewId(named.conversationId, named.slug);
      if (mirrorPath !== filePath && isLocalViewFile(mirrorPath) && identities.lookup(mirrorPath, null) === expectedId) {
        try {
          const mirrorSource = readFileSync(mirrorPath, "utf8");
          const mirrorStat = statSync(mirrorPath);
          const mirrorDataPath = dataPathFor(mirrorPath);
          const mirrorData = existsSync(mirrorDataPath) ? readJsonFile(mirrorDataPath) : undefined;
          const seeded: ConversationView = {
            filePath,
            slug: named.slug,
            source: mirrorSource,
            createdAt: Math.floor(mirrorStat.mtimeMs),
            ...(mirrorData !== undefined && mirrorData !== null ? { data: mirrorData } : {}),
          };
          known.set(filePath, seeded);
          return seeded;
        } catch {
          // Fall through to remote fetch if the local mirror cannot be read.
        }
      }
    }
    return null;
  };
  const scanned = new WeakMap<readonly ViewToolEvent[], Map<string, ConversationView>>();
  const emptyEvents = new WeakSet<readonly ViewToolEvent[]>();
  let lastOfferedMessages: readonly Message[] | null = null;
  let lastOfferedLength = -1;
  let lastOfferedTail: Message | undefined = undefined;
  let lastOfferedConversation: string | null | undefined = undefined;
  const sync = new ViewStorageSync(syncedDisk(), (message, detail) => console.error(`[views] ${message}:`, detail instanceof Error ? detail.message : (detail ?? "")));
  const remotes = new WeakMap<ViewStorageBackend, ViewStorageRemote>();
  const remoteFor = (client: ViewStorageBackend): ViewStorageRemote => {
    let remote = remotes.get(client);
    if (!remote) remotes.set(client, (remote = backendViewStorageRemote(client)));
    return remote;
  };
  const identities = identityIndex();
  const bound = new WeakMap<readonly ViewToolEvent[], string>();
  const history = new ViewHistory();
  let backend: DesktopViewsBackend | null = null;
  const liveData = new ViewLiveDataSync((message, detail) => console.error(`[views] ${message}:`, detail instanceof Error ? detail.message : (detail ?? "")));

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
      const at = live.at > 0 ? live.at / 1000 : Date.now() / 1000;
      utimesSync(tmp, at, at);
      renameSync(tmp, path);
      entry.liveWrittenAt = statSync(path).mtimeMs;
    } catch (error) {
      console.error(`[views] couldn't write live data for ${basename(entry.filePath)}:`, error);
    }
  };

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
  const landed = new Set<string>();

  const bind = (entry: Entry, viewId: string) => {
    if (entry.viewId === viewId) return;
    entry.viewId = viewId;
    const filePath = entry.filePath;
    void entry.storage.move(sync.storage(viewId, async () => readLegacy(filePath), () => readLegacy(filePath)));
    watchLive(entry);
  };
  setViewCompileStore(createViewCompileStore(join(dataDir(), "cache", "views")));
  const preludes = enginePreludes(engine);
  const prewarm = setTimeout(() => {
    for (const head of VIEW_HEADS) void preludes.register(head.key, () => head.text);
  }, PRELUDE_PREWARM_MS);
  (prewarm as { unref?: () => void }).unref?.();
  const vm = engineVm(engine, on, preludes);
  const vmFor = (entry: () => Entry | null): ViewVm => ({
    async start(program, input, events, limits) {
      const began = performance.now();
      let late = false;
      const name = () => basename(entry()?.filePath ?? "view");
      const timer = setTimeout(() => {
        late = true;
        console.error(`[views] ${name()}: Stella's engine hasn't started it after ${ENGINE_START_WARN_MS / 1000} s (no answer to views.start)`);
        const current = entry();
        if (!current) return;
        current.waiting = t("desktop.views.engineDidNotStart", { seconds: ENGINE_START_WARN_MS / 1000 });
        current.status?.write(current.session.current);
      }, ENGINE_START_WARN_MS);
      try {
        return await vm.start(program, input, events, limits, {
          isVisible: () => (entry()?.shown ?? 0) > 0,
          onRunStarted: (runId) => {
            const cur = entry();
            if (!cur) return;
            cur.activeRunId = runId;
            if (HAS_NATIVE_RAF) engine.views.visible(runId, cur.shown > 0);
            if (HAS_DIRECT_CANVAS && cur.boundCanvases) {
              for (const [cid, binding] of cur.boundCanvases) engine.views.bindCanvas(runId, cid, binding);
            }
          },
          onRunEnded: (runId) => {
            const cur = entry();
            if (cur && cur.activeRunId === runId) cur.activeRunId = null;
          },
        });
      } catch (error) {
        console.error(`[views] ${name()}: the engine couldn't start it:`, error instanceof Error ? error.message : error);
        throw error;
      } finally {
        clearTimeout(timer);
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
  const isLocalFile = (entry: Entry): boolean => !entry.remote && entry.preview === undefined && !isInlineViewPath(entry.filePath) && isLocalViewFile(entry.filePath);
  const isLocalApp = (entry: Entry): boolean => isLocalFile(entry) && helpers.has(entry.filePath);
  const holdHelper = (entry: Entry) => {
    if (!entry.appSurfaces || entry.helperHold || !isLocalApp(entry)) return;
    entry.helperHold = helpers.hold(entry.filePath);
  };
  const files = viewFileStore();
  const media = viewMediaCapabilities(files, { dataDir, drive: () => (backend && "call" in backend ? (backend as unknown as ViewDriveClient) : null) });
  const folders = viewFolderCapabilities(engine, files, {
    dataDir,
    scratchDir: viewScratchDir(dataDir, "held"),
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
  }, files, { ...folders, ...media.capabilities }, (viewId) => entriesBySessionId.get(viewId)?.filePath ?? null), {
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
    const view = known.get(entry.filePath);
    if (!view) return;
    const next = remoteViewData(view, entry.live);
    const nextData = next?.data ?? null;
    if (!sameViewData(nextData, entry.lastRemoteData ?? null)) {
      entry.lastRemoteData = nextData;
      entry.session.setData(nextData);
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
        entry.session.report("file", gone ? t("desktop.views.fileGone") : t("desktop.views.cannotRead", { error: (error as Error).message }));
        return;
      }
    }
    if (source === entry.lastSource) return;
    entry.lastSource = source;
    entry.sourceHash = viewSourceHash(source);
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
    if (remote && !inline && !known.has(filePath)) {
      seedRemoteKnown(filePath);
    }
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
    const storage = new MovableViewStorage(viewId ? sync.storage(viewId, async () => readLegacy(filePath), () => readLegacy(filePath)) : fileStorage(filePath));
    if (viewId && !inline) identities.remember(filePath, viewId, source);
    let self: Entry | null = null;
    const session = new ViewSession({
      id: hash(filePath),
      title: titleFor(filePath),
      vm: vmFor(() => (self && entries.get(filePath) === self ? self : null)),
      nativeRune: ENGINE_FEATURES.has("rune-page-v1"),
      kind: known.get(filePath)?.kind ?? cutKinds.get(filePath),
      features: FEATURES,
      memoCheck: MEMO_CHECK,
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
    const lastData = !remote ? rawDataText : null;
    const entry: Entry = { session, filePath, storage, viewId, unwatch: null, refs: 0, shown: 0, closeTimer: null, fullCloseAt: 0, lastSource: null, lastData, lastRemoteData: remote ? data : undefined, sourceHash: "", remote, live: null, liveOff: null, liveWrittenAt: 0 };
    self = entry;
    session.setVisible(false);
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
    session.setParked(parked);
    entries.set(filePath, entry);
    entriesBySessionId.set(session.id, entry);
    if (!remote) watchFile(entry);
    watchLive(entry);
    readSource(entry, source, true);
    return entry;
  };

  function touch(entry: Entry) {
    if (entry.touchTimer) clearTimeout(entry.touchTimer);
    entry.touchTimer = setTimeout(() => {
      entry.touchTimer = null;
      if (entries.get(entry.filePath) !== entry) return;
      readSource(entry);
      if (!entry.remote) readData(entry);
    }, 2);
  }

  function watchFile(entry: Entry) {
    if (entry.unwatch) return;
    const names = new Set([basename(entry.filePath), basename(dataPathFor(entry.filePath))]);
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
    media.closeView(entry.session.id);
    entry.session.dispose();
    entries.delete(filePath);
    if (entriesBySessionId.get(entry.session.id) === entry) entriesBySessionId.delete(entry.session.id);
    if (entry.preview === undefined) helpers.forget(filePath);
    if (entry.preview === undefined && !isInlineViewPath(filePath)) void rm(viewStatusPath(filePath), { force: true }).catch(() => {});
  };

  // History may start from the live view. A shot has no backing file, storage or capabilities.
  const openPreview = (key: string, version: Pick<ViewVersion, "title" | "source"> & { data?: unknown; kind?: "app" | "view" }, theme: ViewTheme, historyPath?: string): Entry => {
    const existing = entries.get(key);
    if (existing) {
      if (existing.closeTimer) clearTimeout(existing.closeTimer);
      existing.closeTimer = null;
      return existing;
    }
    const live = historyPath ? entries.get(historyPath) : undefined;
    const meta = historyPath ? known.get(historyPath) : version;
    let data: unknown = meta?.data ?? null;
    try {
      if (live?.lastRemoteData !== undefined && live.lastRemoteData !== null) data = live.lastRemoteData;
      else if (live?.lastData) data = JSON.parse(live.lastData);
    } catch {
      // The live view's data is half-written: the conversation's copy.
    }
    const storage = new MovableViewStorage(previewStorage(live?.storage ?? null));
    const session = new ViewSession({
      id: historyPath ? hash(key) : key, title: version.title, kind: meta?.kind, vm, nativeRune: ENGINE_FEATURES.has("rune-page-v1"),
      features: FEATURES, storage, capabilities: historyPath ? caps : {}, theme, data, requestFrame, now,
    });
    const entry: Entry = { session, filePath: key, storage, viewId: null, unwatch: null, refs: 0, shown: 0, closeTimer: null, fullCloseAt: 0, lastSource: null, lastData: null, sourceHash: "", remote: true, preview: version.source, live: null, liveOff: null, liveWrittenAt: 0 };
    session.setVisible(false);
    session.setParked(parked);
    entries.set(key, entry);
    if (historyPath) {
      entriesBySessionId.set(session.id, entry);
      readSource(entry);
    } else {
      entry.lastSource = version.source;
      void session.load(version.source, PRIVATE_SHOT_FILE);
    }
    return entry;
  };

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

  let lastTheme: ViewTheme = { dark: true, accent: "#3b82f6", platform: "desktop" };
  const outputs = join(dataDir(), "outputs", "views");
  const preOpen = (name: string) => {
    if (name.endsWith(".data.json")) {
      const stem = join(outputs, name.slice(0, -".data.json".length));
      for (const ext of ["tsx", "ts", "jsx", "js"]) {
        const entry = entries.get(`${stem}.view.${ext}`);
        if (entry && !entry.remote) touch(entry);
      }
      return;
    }
    if (!isViewPath(name)) return;
    const filePath = join(outputs, name);
    const running = entries.get(filePath);
    if (running) {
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
      const wasVisible = entry.shown > 0;
      shown = next;
      entry.shown += next ? 1 : -1;
      const isVisible = entry.shown > 0;
      entry.session.setVisible(isVisible);
      if (HAS_NATIVE_RAF && wasVisible !== isVisible && entry.activeRunId) {
        engine.views.visible(entry.activeRunId, isVisible);
      }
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
      media.stopView(entry.session.id);
      const delayMs = Math.max(0, Math.max(nowMs + keepAliveMs, entry.fullCloseAt) - nowMs);
      entry.closeTimer = setTimeout(() => close(entry.filePath), delayMs);
      entry.closeTimer.unref?.();
    };
    return Object.assign(release, { setShown });
  };

  const restore = async (filePath: string, versionId: string): Promise<{ restored: boolean; shared: boolean; error?: string }> => {
    const target = history.find(filePath, versionId);
    if (!target) return { restored: false, shared: false, error: t("desktop.views.versionGone") };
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
      known.set(filePath, { filePath, slug: args.slug, title: args.title, source: args.source, createdAt: args.createdAt, by: version.by, kind: prior?.kind, ...(prior?.data !== undefined ? { data: prior.data, ...(prior.dataAt !== undefined ? { dataAt: prior.dataAt } : {}) } : {}) });
      const entry = entries.get(filePath);
      if (entry) readSource(entry);
    }
    if (!conversationId || !backend?.call) return { restored: true, shared: false };
    if (currentAccount === "local-owner") {
      try {
        const kind = known.get(filePath)?.kind ?? cutKinds.get(filePath);
        await backend.call("viewIndex.record", {
          conversationId,
          filePath: args.filePath,
          slug: args.slug,
          title: args.title,
          source: args.source,
          createdAt: args.createdAt,
          ...(kind !== undefined ? { kind } : {}),
        });
      } catch (error) {
        console.error("[views] couldn't index a local restore:", error);
      }
      return { restored: true, shared: false };
    }
    try {
      const { posted } = await backend.call("conversations.publishView", args);
      return { restored: true, shared: posted };
    } catch (error) {
      console.error("[views] couldn't publish a restore:", error);
      return { restored: true, shared: false, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const host = {
    isViewPath,
    subscribe(filePath: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void, options?: { app?: boolean; shown?: boolean; still?: boolean }): ViewRelease {
      lastTheme = theme;
      const entry = open(filePath, theme);
      const isStill = Boolean(options?.still);
      const release = attach(entry, theme, listener, isStill ? STILL_KEEP_ALIVE_MS : KEEP_ALIVE_MS, options?.shown ?? true, isStill);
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
    helperStatus: (filePath: string) => helpers.status(filePath),
    /** A call to an App's helper here from another of the person's devices (`helper.fetch`). */
    helperFetch: (params: Record<string, unknown>) => remoteCalls.fetch(params),
    /** How this computer's Apps reach helpers on the person's other computers (from the UI, null while signed out). */
    connectRemoteHelpers(next: RemoteHelpers | null) {
      remoteHelpers = next;
    },
    history: (filePath: string): readonly ViewVersion[] => history.versions(filePath),
    previewing: (filePath: string): ViewVersion | null => history.preview(filePath),
    setPreview: (filePath: string, versionId: string | null) => history.setPreview(filePath, versionId),
    onHistory: (listener: (filePath: string) => void): (() => void) => history.subscribe(listener),
    subscribePreview(filePath: string, versionId: string, theme: ViewTheme, listener: (snapshot: ViewSnapshot) => void): ViewRelease {
      const draft = shots.draft(filePath, versionId);
      if (draft) return attach(openPreview(filePath, draft, theme), theme, listener, 0, false, true);
      const version = history.find(filePath, versionId);
      if (!version) {
        listener({ status: "failed", tree: null, rev: 0, problem: { phase: "history", message: t("desktop.views.versionGone") }, keys: [], firstRenderMs: null, swapMs: null });
        return () => undefined;
      }
      return attach(openPreview(viewPreviewKey(filePath, version.id), version, theme, filePath), theme, listener, 5_000, true, true);
    },
    restore,
    subscribeCanvas(filePath: string, canvasId: number, listener: ViewCanvasListener): () => void {
      const entry = entries.get(filePath);
      return entry ? entry.session.subscribeCanvas(canvasId, listener) : () => undefined;
    },
    bindCanvas(filePath: string, canvasId: number, binding: EngineCanvasBinding | null): () => void {
      if (!HAS_DIRECT_CANVAS) return () => undefined;
      const entry = entries.get(filePath);
      if (!entry) return () => undefined;
      if (!binding) {
        entry.boundCanvases?.delete(canvasId);
        if (entry.activeRunId) engine.views.unbindCanvas(entry.activeRunId, canvasId);
        return () => undefined;
      }
      entry.boundCanvases ??= new Map();
      entry.boundCanvases.set(canvasId, binding);
      if (entry.activeRunId) engine.views.bindCanvas(entry.activeRunId, canvasId, binding);
      return () => {
        if (entry.boundCanvases?.get(canvasId) !== binding) return;
        entry.boundCanvases.delete(canvasId);
        if (entry.activeRunId) engine.views.unbindCanvas(entry.activeRunId, canvasId);
      };
    },
    snapshot: (filePath: string): ViewSnapshot | null => entries.get(filePath)?.session.current ?? null,
    isShown: (filePath: string): boolean => (entries.get(filePath)?.shown ?? 0) > 0,
    onShot: (listener: (job: ViewShotJob) => void): (() => void) => shots.onRequest((job) => {
      // The file watcher can create the session before its saved tool event exists.
      if (job.draftTitle === undefined) entries.get(job.filePath)?.session.setKind(job.kind);
      listener(job);
    }),
    finishShot: (id: string, drawn: DrawnViewShot): Promise<void> => shots.finish(id, drawn),
    dispatch: (filePath: string, handler: number, value?: unknown) => withEntry(filePath, (e) => {
      e.used = true;
      return e.session.dispatch(handler, value);
    }),
    key: (filePath: string, chord: string) => withEntry(filePath, (e) => {
      e.used = true;
      return e.session.key(chord);
    }),
    /** A call from an HTML view's page (its `window.stella`), answered by the view's session. */
    call: async (filePath: string, method: string, args: unknown[], progress?: (value: unknown) => void): Promise<unknown> => {
      const entry = entries.get(filePath);
      if (!entry) throw new Error("This view isn't open.");
      entry.used = true;
      return await entry.session.call(method as ViewCallMethod, args, progress);
    },
    /** The person pressed something in an HTML view's page (seen by the renderer, not reported by the page). */
    press: (filePath: string) => withEntry(filePath, (e) => {
      e.used = true;
      e.session.press();
    }),
    viewport: (filePath: string, width: number, height: number) => withEntry(filePath, (e) => e.session.setViewport(width, height)),
    theme: (filePath: string, theme: ViewTheme) => withEntry(filePath, (e) => e.session.setTheme(theme)),
    restart: (filePath: string) => withEntry(filePath, (e) => void e.session.restart()),
    logs: (filePath: string) => entries.get(filePath)?.session.logs.slice() ?? [],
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
          if (view.cut) {
            if (view.kind && !known.get(view.filePath)?.kind) {
              cutKinds.set(view.filePath, view.kind);
              entries.get(view.filePath)?.session.setKind(view.kind);
            }
            continue;
          }
          cutKinds.delete(view.filePath);
          const previous = known.get(view.filePath);
          const stored = view.kind || !previous?.kind ? view : { ...view, kind: previous.kind };
          const fromChat = conversationId ? syncedViewId(conversationId, view.slug ?? viewSlugFromPath(view.filePath)) : null;
          const resolvedViewId = onComputer ? fromChat : (viewIdFromPath(view.filePath) ?? fromChat ?? identities.lookup(view.filePath, view.source));
          if (previous) {
            if (!supersedesConversationView(view, previous)) continue;
            if (previous.source === view.source && sameViewData(previous.data, view.data) && previous.problems === view.problems && previous.kind === (view.kind ?? previous.kind)) {
              if (view.createdAt > previous.createdAt) {
                known.set(view.filePath, stored);
                persistIndexedCache(stored, resolvedViewId);
              }
              continue;
            }
          }
          known.set(view.filePath, stored);
          persistIndexedCache(stored, resolvedViewId);
          const entry = entries.get(view.filePath);
          entry?.session.setKind(view.kind);
          if (entry?.remote) {
            readSource(entry);
          } else if (view.indexed === true && isLocalViewFile(view.filePath)) {
            let localStat: Stats | null = null;
            let localDiskSource: string | null = null;
            try {
              localStat = statSync(view.filePath);
              localDiskSource = readFileSync(view.filePath, "utf8");
            } catch {
              localStat = null;
            }
            const sourceNewer =
              localStat !== null &&
              localDiskSource !== null &&
              localDiskSource !== view.source &&
              typeof view.createdAt === "number" &&
              view.createdAt > Math.ceil(localStat.mtimeMs) + 50;
            const dataPath = dataPathFor(view.filePath);
            const dataMissing = view.data !== undefined && !existsSync(dataPath);
            const nextDataText = dataMissing ? JSON.stringify(view.data, null, 2) : null;
            if (sourceNewer || dataMissing) {
              if (view.filePath.startsWith(outputs + sep)) {
                let wroteSource = false;
                let wroteData = false;
                if (sourceNewer) {
                  const tmp = `${view.filePath}.${process.pid}.tmp`;
                  try {
                    backupReplacedSource(view.filePath, localStat);
                    writeFileSync(tmp, view.source);
                    const at = view.createdAt / 1000;
                    utimesSync(tmp, at, at);
                    renameSync(tmp, view.filePath);
                    wroteSource = true;
                  } catch (error) {
                    try {
                      rmSync(tmp, { force: true });
                    } catch {}
                    console.error(`[views] couldn't update local view ${basename(view.filePath)}:`, error);
                  }
                }
                if (dataMissing && nextDataText !== null && (!sourceNewer || wroteSource)) {
                  const dataTmp = `${dataPath}.${process.pid}.tmp`;
                  try {
                    writeFileSync(dataTmp, nextDataText);
                    // viewIndex.get carries no data_at (only code updatedAt); mtime 0 lets liveData's real dataAt win until edited locally.
                    utimesSync(dataTmp, 0, 0);
                    if (!existsSync(dataPath)) {
                      renameSync(dataTmp, dataPath);
                      wroteData = true;
                    } else {
                      rmSync(dataTmp, { force: true });
                    }
                  } catch (error) {
                    try {
                      rmSync(dataTmp, { force: true });
                    } catch {}
                    console.error(`[views] couldn't write missing data for ${basename(view.filePath)}:`, error);
                  }
                }
                if (entry) {
                  if (wroteData) readData(entry);
                  if (wroteSource) readSource(entry, view.source);
                }
              } else if (entry) {
                if (dataMissing && nextDataText !== null && entry.lastData === null) {
                  entry.lastData = nextDataText;
                  entry.session.setData(view.data);
                }
                if (sourceNewer) {
                  entry.lastSource = view.source;
                  entry.sourceHash = viewSourceHash(view.source);
                  void entry.session.load(view.source, basename(entry.filePath), { freshIfStateBreaks: view.by?.kind === "restore" });
                }
              }
            }
          }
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
          const fromChat = syncedViewId(conversationId, view.slug ?? viewSlugFromPath(view.filePath));
          const viewId = isRemoteConversationId(conversationId) ? fromChat : (viewIdFromPath(view.filePath) ?? fromChat);
          if (!viewId) continue;
          const entry = entries.get(view.filePath);
          identities.remember(view.filePath, viewId, entry?.lastSource ?? (view.cut ? null : view.source));
          if (entry) bind(entry, viewId);
        }
      }
    },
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
      const nextAccount = client ? account : null;
      const firstAccount = currentAccount === undefined;
      const changedAccount = !firstAccount && nextAccount !== currentAccount;
      if (firstAccount || changedAccount) {
        for (const timer of indexedCacheTimers.values()) clearTimeout(timer);
        indexedCacheTimers.clear();
        currentAccount = nextAccount;
        if (changedAccount) {
          known.clear();
          cutKinds.clear();
          elsewhere.clear();
          lastOfferedMessages = null;
          lastOfferedLength = -1;
          lastOfferedTail = undefined;
          lastOfferedConversation = undefined;
        } else if (nextAccount !== null) {
          for (const [fp, v] of known) {
            persistIndexedCache(v, viewIdFromPath(fp) ?? identities.lookup(fp, v.source));
          }
        }
        for (const entry of entries.values()) {
          if (!entry.remote || entry.preview !== undefined || entry.lastSource !== null || known.has(entry.filePath)) continue;
          if (seedRemoteKnown(entry.filePath, entry.viewId)) {
            readSource(entry);
          }
        }
      }
      if (!sync.connect(nextAccount, remote)) return;
      for (const entry of entries.values()) {
        if (!entry.viewId) continue;
        const filePath = entry.filePath;
        void entry.storage.move(sync.storage(entry.viewId, async () => readLegacy(filePath), () => readLegacy(filePath)));
      }
    },
    syncState: (filePath: string): { viewId: string | null; account: string | null; connected: boolean; synced: boolean; guests?: "live" | "past" } | null => {
      const entry = entries.get(filePath);
      if (!entry) return null;
      const target = entry.storage.target as { synced?: boolean; account?: string | null };
      return { viewId: entry.viewId, account: target.account ?? null, connected: sync.connected, synced: target.synced ?? true, guests: entry.storage.guests() };
    },
    onNotice(listener: (notice: ViewNotice) => void): () => void {
      noticeListeners.add(listener);
      return () => noticeListeners.delete(listener);
    },
    reload: (filePath: string) => withEntry(filePath, (e) => {
      e.lastSource = null;
      readSource(e);
    }),
    dispose() {
      for (const timer of indexedCacheTimers.values()) clearTimeout(timer);
      indexedCacheTimers.clear();
      dropHibernateHold();
      stopParking();
      clearTimeout(prewarm);
      try { outputsWatcher?.(); } catch {}
      shots.dispose();
      remoteCalls.dispose();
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
  // A catalog App opened from an installed Stella's own folder (a tab or Recently opened entry from before release slots,
  // or a release slot's path) is the App's one copy in the data folder: the same view, its data and its helper's state.
  const FILE_METHODS = [
    "subscribe", "helperStatus", "history", "previewing", "setPreview", "subscribePreview", "subscribeCanvas", "bindCanvas",
    "snapshot", "isShown", "dispatch", "key", "call", "press", "viewport", "theme", "restart", "logs", "syncState", "reload",
  ] as const;
  for (const name of FILE_METHODS) {
    const method = host[name] as (filePath: string, ...rest: unknown[]) => unknown;
    (host as Record<string, unknown>)[name] = (filePath: string, ...rest: unknown[]) => method(canonicalViewPath(filePath), ...rest);
  }
  return host;
}

export type ViewsHost = ReturnType<typeof createViewsHost>;

function sendToChat(text: string, title: string, viewPath: string | null, label: unknown): Promise<void> {
  const target = (globalThis as { window?: EventTarget }).window;
  if (!target) return Promise.reject(new Error("send needs Stella's chat, which isn't running here"));
  return new Promise((resolve, reject) => {
    const detail: StellaSendMessageDetail = {
      text,
      triggerKind: VIEW_SEND_TRIGGER,
      triggerSource: title,
      ...(typeof label === "string" ? { viewLabel: label } : {}),
      ...(viewPath ? { viewPath } : {}),
      onResult: (accepted) => (accepted ? resolve() : reject(new Error("Stella's chat didn't take the message"))),
    };
    target.dispatchEvent(new CustomEvent(STELLA_SEND_MESSAGE_EVENT, { detail }));
  });
}
