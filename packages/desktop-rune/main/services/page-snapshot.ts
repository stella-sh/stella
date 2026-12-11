import { BrowserWindow, nativeImage, session, type WebContents } from "../../host/platform/index.ts";
import { currentEphemeralContextId, disposeEphemeralContext } from "../../host/platform/chromium-profiles.ts";
import { currentHostScope } from "../../host/kernel/host-scope.ts";
import { isAssetDocumentPath } from "@stella/contracts/html-relative-assets";
import {
  PAGE_PREVIEW_JPEG_QUALITY,
  PAGE_PREVIEW_LAYOUTS,
  PAGE_PREVIEW_SETTLE_MS,
  PAGE_PREVIEW_TIMEOUT_MS,
  PAGE_PREVIEW_VIEWPORT,
  type PagePreviewShape,
} from "@stella/contracts/page-preview";
import {
  canvasUrlForLocalFile,
  registerCanvasHtml,
  serveCanvasProtocol,
} from "../source/canvas-protocol.js";

const PARTITION = "stella-page-snapshots";
const IDLE_BLANK_MS = 250;
const IDLE_CLOSE_MS = 4_000;
const FONTS_WAIT_MS = 2_500;
const EMULATION_WAIT_MS = 2_000;
const JOB_DEADLINE_MS = 30_000;
const MAX_CONCURRENT_HOSTS = 4;

export type PageSnapshotSource =
  | { kind: "file"; filePath: string }
  | { kind: "html"; html: string; drivePath?: string; devicePath?: string };

type SnapshotSlot = {
  generation: number;
  window: BrowserWindow;
  mediaEmulated: boolean;
  appliedShape: PagePreviewShape | null;
  dirty: boolean;
  blankTimer: ReturnType<typeof setTimeout> | null;
  blankPending: Promise<void> | null;
};

type BunImageCtor = new (bytes: Uint8Array) => {
  resize(width: number, height: number): {
    jpeg(options: { quality: number }): { bytes(): Promise<Uint8Array> };
  };
};

let sessionReady = false;
let boundScope: ReturnType<typeof currentHostScope> = null;
let generation = 0;
let ownedContextId: string | undefined;
const allSlots = new Set<SnapshotSlot>();
const idleSlots: SnapshotSlot[] = [];
const waiters: Array<() => void> = [];
let activeJobs = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

const normalizeDocUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return raw;
  }
};

const prepareSession = () => {
  const scope = currentHostScope();
  if (scope && scope !== boundScope) {
    boundScope = scope;
    scope.onDispose(() => {
      disposePageSnapshots();
    });
  }
  if (sessionReady) return;
  sessionReady = true;
  serveCanvasProtocol(PARTITION);
};

const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T | null> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });

const destroySlot = (slot: SnapshotSlot) => {
  allSlots.delete(slot);
  if (slot.blankTimer) {
    clearTimeout(slot.blankTimer);
    slot.blankTimer = null;
  }
  slot.dirty = true;
  const idx = idleSlots.indexOf(slot);
  if (idx >= 0) idleSlots.splice(idx, 1);
  if (!slot.window.isDestroyed()) slot.window.destroy();
};

const createSlot = (gen: number): SnapshotSlot => {
  prepareSession();
  const created = new BrowserWindow({
    show: false,
    width: PAGE_PREVIEW_VIEWPORT.width,
    height: PAGE_PREVIEW_VIEWPORT.height,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { partition: PARTITION, offscreen: true },
  });
  const contents = created.webContents;
  contents.setAudioMuted(true);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  const slot: SnapshotSlot = {
    generation: gen,
    window: created,
    mediaEmulated: false,
    appliedShape: null,
    dirty: false,
    blankTimer: null,
    blankPending: null,
  };
  allSlots.add(slot);
  created.on("closed", () => {
    allSlots.delete(slot);
    if (slot.blankTimer) {
      clearTimeout(slot.blankTimer);
      slot.blankTimer = null;
    }
    const idx = idleSlots.indexOf(slot);
    if (idx >= 0) idleSlots.splice(idx, 1);
  });
  return slot;
};

const disposeOwnedContext = () => {
  const targetId = ownedContextId;
  ownedContextId = undefined;
  void disposeEphemeralContext(session.fromPartition(PARTITION), targetId).catch(() => undefined);
};

/** Closes every owned snapshot window, settles queued waiters, and disposes the owned incognito context. */
export const disposePageSnapshots = () => {
  generation += 1;
  sessionReady = false;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  for (const slot of [...allSlots]) {
    destroySlot(slot);
  }
  idleSlots.length = 0;
  const queued = waiters.splice(0, waiters.length);
  for (const wake of queued) wake();
  disposeOwnedContext();
};

const acquireSlot = async (myGen: number): Promise<SnapshotSlot | null> => {
  while (activeJobs >= MAX_CONCURRENT_HOSTS) {
    if (myGen !== generation) return null;
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  if (myGen !== generation) return null;
  activeJobs += 1;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  while (idleSlots.length > 0) {
    const candidate = idleSlots.pop()!;
    if (candidate.blankTimer) {
      clearTimeout(candidate.blankTimer);
      candidate.blankTimer = null;
    }
    // Never reuse a destroyed, dirty, previous-generation, or mid-blank-navigation slot.
    if (
      candidate.generation !== myGen ||
      candidate.dirty ||
      candidate.blankPending !== null ||
      candidate.window.isDestroyed()
    ) {
      destroySlot(candidate);
      continue;
    }
    return candidate;
  }
  return createSlot(myGen);
};

const scheduleIdleCleanup = (myGen: number) => {
  if (activeJobs > 0 || idleSlots.length === 0 || myGen !== generation) return;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeJobs > 0 || myGen !== generation) return;
    while (idleSlots.length > 0) {
      destroySlot(idleSlots.pop()!);
    }
    disposeOwnedContext();
  }, IDLE_CLOSE_MS);
  idleTimer.unref?.();
};

const releaseSlot = (slot: SnapshotSlot, discard: boolean) => {
  activeJobs = Math.max(0, activeJobs - 1);
  const currentGen = slot.generation === generation;
  const hasWaiting = waiters.length > 0 && currentGen;
  if (!currentGen || discard || slot.dirty || slot.window.isDestroyed()) {
    destroySlot(slot);
  } else if (!hasWaiting && idleSlots.length >= 1) {
    // Keep at most one warm host while idle; release burst slots immediately.
    destroySlot(slot);
  } else {
    if (!hasWaiting && !slot.window.webContents.isDestroyed()) {
      slot.blankTimer = setTimeout(() => {
        slot.blankTimer = null;
        if (slot.generation !== generation || !idleSlots.includes(slot) || slot.window.isDestroyed()) {
          return;
        }
        const nav = slot.window.webContents
          .loadURL("about:blank")
          .then(
            () => undefined,
            () => {
              slot.dirty = true;
            },
          )
          .finally(() => {
            if (slot.blankPending === nav) slot.blankPending = null;
          });
        slot.blankPending = nav;
      }, IDLE_BLANK_MS);
      slot.blankTimer.unref?.();
    }
    idleSlots.push(slot);
  }
  const next = waiters.shift();
  if (next) next();
  else if (activeJobs === 0 && currentGen) {
    if (idleSlots.length > 0) scheduleIdleCleanup(slot.generation);
    else disposeOwnedContext();
  }
};

const emulateStillPage = async (slot: SnapshotSlot, shape: PagePreviewShape): Promise<boolean> => {
  const contents = slot.window.webContents;
  if (contents.isDestroyed()) return false;
  if (slot.mediaEmulated && slot.appliedShape === shape && contents.debugger.isAttached()) {
    return true;
  }
  const { viewport, scale } = PAGE_PREVIEW_LAYOUTS[shape];
  try {
    if (!contents.debugger.isAttached()) {
      contents.debugger.attach("1.3");
      slot.mediaEmulated = false;
      slot.appliedShape = null;
    }
    const commands: Promise<unknown>[] = [];
    if (!slot.mediaEmulated) {
      commands.push(
        contents.debugger.sendCommand("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-reduced-motion", value: "reduce" },
            { name: "prefers-color-scheme", value: "light" },
          ],
        }),
      );
    }
    if (slot.appliedShape !== shape) {
      // The shape's screen: a card is a desktop window's first screen, a page a phone's, drawn sharp.
      commands.push(
        contents.debugger.sendCommand("Emulation.setDeviceMetricsOverride", {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: scale,
          mobile: false,
        }),
      );
    }
    if (commands.length > 0) await Promise.all(commands);
    slot.mediaEmulated = true;
    slot.appliedShape = shape;
    if (slot.generation === generation && ownedContextId === undefined) {
      const ctxId = await currentEphemeralContextId(contents.session);
      if (ctxId && slot.generation === generation) ownedContextId = ctxId;
    }
    return true;
  } catch {
    slot.mediaEmulated = false;
    slot.appliedShape = null;
    slot.dirty = true;
    return false;
  }
};

const urlFor = async (source: PageSnapshotSource): Promise<string | null> => {
  if (source.kind === "file") return await canvasUrlForLocalFile(source.filePath);
  if (source.drivePath) {
    const drivePath = source.drivePath.replace(/^\/+/u, "");
    return isAssetDocumentPath(drivePath)
      ? registerCanvasHtml(source.html, `/${drivePath}`, "drive")
      : registerCanvasHtml(source.html);
  }
  return registerCanvasHtml(source.html, source.devicePath ?? null);
};

/** The emulated screen as raw PNG bytes (at the shape's scale), or the window's pixels without DevTools. */
const screenshotBytes = async (contents: WebContents): Promise<Uint8Array | null> => {
  try {
    const shot = (await contents.debugger.sendCommand("Page.captureScreenshot", { format: "png" })) as { data?: unknown };
    if (typeof shot?.data === "string" && shot.data) return Buffer.from(shot.data, "base64");
  } catch {}
  const fallback = await contents.capturePage();
  if (!fallback || fallback.isEmpty()) return null;
  return fallback.toPNG();
};

const renderJpeg = async (
  pngBytes: Uint8Array,
  width: number,
  height: number,
): Promise<Buffer> => {
  const BunImage = (globalThis as { Bun?: { Image?: BunImageCtor } }).Bun?.Image;
  if (typeof BunImage === "function") {
    const out = await new BunImage(pngBytes)
      .resize(width, height)
      .jpeg({ quality: PAGE_PREVIEW_JPEG_QUALITY })
      .bytes();
    return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  }
  const image = nativeImage.createFromBuffer(pngBytes);
  if (image.isEmpty()) return Buffer.alloc(0);
  return image
    .resize({ width, height, quality: "best" })
    .toJPEG(PAGE_PREVIEW_JPEG_QUALITY);
};

const capture = async (slot: SnapshotSlot, url: string, shape: PagePreviewShape): Promise<Buffer | null> => {
  const contents = slot.window.webContents;
  if (contents.isDestroyed() || slot.generation !== generation) return null;
  const layout = PAGE_PREVIEW_LAYOUTS[shape];
  const emulated = await withTimeout(emulateStillPage(slot, shape), EMULATION_WAIT_MS);
  if (emulated !== true || contents.isDestroyed() || slot.generation !== generation) {
    slot.dirty = true;
    return null;
  }
  const loaded = await withTimeout(
    contents.loadURL(url).then(
      () => "loaded" as const,
      () => "failed" as const,
    ),
    PAGE_PREVIEW_TIMEOUT_MS,
  );
  // Require confirmed load completion (reject both explicit load errors and timeouts) so a
  // reused slot can never photograph the previous document's pixels.
  if (loaded !== "loaded" || contents.isDestroyed() || slot.generation !== generation) {
    slot.dirty = true;
    return null;
  }
  if (normalizeDocUrl(contents.getURL()) !== normalizeDocUrl(url)) {
    slot.dirty = true;
    return null;
  }
  await withTimeout(
    contents.executeJavaScript(
      "document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true",
      true,
    ),
    FONTS_WAIT_MS,
  );
  if (contents.isDestroyed() || slot.generation !== generation) return null;
  await new Promise((resolve) => setTimeout(resolve, PAGE_PREVIEW_SETTLE_MS));
  if (
    contents.isDestroyed() ||
    slot.generation !== generation ||
    normalizeDocUrl(contents.getURL()) !== normalizeDocUrl(url)
  ) {
    slot.dirty = true;
    return null;
  }
  const pngBytes = await withTimeout(screenshotBytes(contents), PAGE_PREVIEW_TIMEOUT_MS);
  if (!pngBytes || pngBytes.byteLength === 0 || slot.generation !== generation) {
    slot.dirty = true;
    return null;
  }
  const jpeg = await renderJpeg(pngBytes, layout.image.width, layout.image.height);
  return jpeg.byteLength > 0 ? jpeg : null;
};

export const snapshotPage = async (
  source: PageSnapshotSource,
  shape: PagePreviewShape = "card",
): Promise<Buffer | null> => {
  const myGen = generation;
  // Acquire a pool slot BEFORE registering HTML in canvas-protocol so bursts cannot overflow
  // its 32-item / 128 MiB LRU and evict queued or active snapshot documents.
  const slot = await acquireSlot(myGen);
  if (!slot) return null;
  let discard = false;
  try {
    const url = await urlFor(source).catch(() => null);
    if (!url || myGen !== generation) return null;
    const outcome = await withTimeout(
      capture(slot, url, shape).then((jpeg) => ({ jpeg })),
      JOB_DEADLINE_MS,
    );
    discard = outcome === null || outcome.jpeg === null || slot.dirty;
    return outcome?.jpeg ?? null;
  } catch {
    discard = true;
    return null;
  } finally {
    releaseSlot(slot, discard);
  }
};

export const snapshotPageDataUrl = async (
  source: PageSnapshotSource,
): Promise<string | null> => {
  const jpeg = await snapshotPage(source);
  return jpeg ? `data:image/jpeg;base64,${jpeg.toString("base64")}` : null;
};
