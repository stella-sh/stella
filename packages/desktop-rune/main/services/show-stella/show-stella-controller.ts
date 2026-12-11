import { execFile } from "node:child_process";
import { createWriteStream, promises as fs, type WriteStream } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  nativeImage,
  screen,
  type Display,
  type WebContents,
} from "../../../host/platform/index.ts";
import type { ShowCaptureAttachment } from "@stella/contracts";
import type {
  ShowStellaCardStrings,
  ShowStellaInk,
  ShowStellaOverlayInfo,
  ShowStellaOverlayState,
  ShowStellaRecorded,
  ShowStellaRecorderResult,
  ShowStellaReviewAction,
  ShowStellaReviewState,
  ShowStellaSendRequest,
  ShowStellaStatus,
  ShowStellaTranscript,
  ShowStellaBuildResult,
  ShowStellaIntro,
} from "@stella/contracts/desktop/show-stella";
import { showStellaIntro, showStellaRecorded, showStellaSend } from "../../api/events.js";
import { resolveNativeHelperPath } from "../../native-helper-path.js";
import { hasMacPermission, requestMacPermission } from "../../utils/macos-permissions.js";
import { openMacPermissionSettings } from "../../utils/macos-permission-settings.js";
import { applyShortcutRegistration } from "../../api/shortcut-registration.js";
import { ShowStellaInput, type CaptureTimeline, type HookEvent } from "./show-stella-input.js";
import { ShowPanel, type PanelEvent } from "./show-panel.js";
import { t } from "../i18n-service.js";

const HELPER = "stella_show";
const SHORTCUT = "Alt+Shift+S";
const FALLBACK_SHORTCUT = "Control+Alt+S";
const UNDO_SHORTCUT = "CommandOrControl+Z";
const DISCARD_SHORTCUT = "Escape";
const RESTART_GUARD_MS = 400;
const MAX_DURATION_MS = 10 * 60_000;
const RECORDER_STOP_TIMEOUT_MS = 15_000;
const BUILD_TIMEOUT_MS = 180_000;
const FRAME_EDGE = 1600;
const FRAME_INTERVAL_MS = 200;
const MAX_PENDING_FRAME_WRITES = 8;
const PREVIEW_WIDTH = 720;
const RECORDING_KEEP_MS = 7 * 24 * 60 * 60_000;
const CAPTURE_KEEP_MS = 30 * 24 * 60 * 60_000;
const CAPTURES_DIR = "captures";
/** Kept once Record screen's intro has been answered on this computer (data dir relative). */
const INTRO_SEEN_FILE = path.join("state", "show-stella", "intro-seen.json");
const DAY_FOLDER = /^\d{4}-\d{2}-\d{2}$/;
const SAID_PREVIEW_CHARS = 140;
const REVIEW_SAFETY_MS = 3 * 60_000;
const KEEP_AFTER_MS = 20_000;
const HOVER_HOLD_MAX_MS = 60_000;
const CARD_TOP = 14;
const SEND_TIMEOUT_MS = 2 * 60_000;

type OverlayApi = {
  startShowStella: (state: ShowStellaOverlayState) => Promise<boolean>;
  sendShowStellaInk: (ink: ShowStellaInk) => void;
  stopShowStellaRecorder: (captureId: string) => void;
  showStellaFinishing: (captureId: string) => void;
  endShowStella: () => void;
  setShowStellaFocusable: (focusable: boolean) => void;
  getOverlayOrigin: () => { x: number; y: number };
  getWebContents: () => WebContents | null;
};

type InputHook = {
  subscribeCapture: (listener: (type: string, event: HookEvent) => void) => boolean;
  unsubscribeCapture: () => void;
};

type CaptureService = {
  upsertShowCapture: (capture: ShowCaptureAttachment, options?: { add?: boolean }) => boolean;
};

export type ShowStellaControllerOptions = {
  getStellaDataDir: () => string | null;
  getOverlay: () => OverlayApi | null;
  getFullWindow: () => BrowserWindow | null;
  ensureFullWindow: () => BrowserWindow | null;
  showFullWindow: () => void;
  input: InputHook;
  captureService: CaptureService;
};

type Recording = {
  id: string;
  dir: string;
  startedAtMs: number;
  startedTicks: number;
  display: Display;
  input: ShowStellaInput | null;
  phase: "starting" | "recording" | "stopping";
  discard: boolean;
  recorderStartedAtMs: number | null;
  video: WriteStream | null;
  videoName: string | null;
  videoFailed: boolean;
  videoBytesQueued: number;
  videoWriteQueue: Buffer[];
  videoWaitingDrain: boolean;
  videoDrainWaiters: Array<() => void>;
  writes: Set<Promise<unknown>>;
  frameQueue: Array<{ t: number; jpeg: ArrayBuffer }>;
  frameDrainWaiters: Array<() => void>;
  stopped: ((result: ShowStellaRecorderResult | null) => void) | null;
  maxTimer: NodeJS.Timeout | null;
  undoRegistered: boolean;
};

type Pending = { id: string; dir: string; durationMs: number; hasAudio: boolean };

type Review = {
  id: string;
  dir: string;
  durationMs: number;
  display: { x: number; y: number; width: number; height: number };
  top: number;
  capture: ShowCaptureAttachment | null;
  timer: NodeJS.Timeout | null;
  engaged: boolean;
  typing: boolean;
  readyAt: number | null;
  keepTimer: NodeJS.Timeout | null;
};

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const supportedPlatform = () => process.platform === "darwin" || process.platform === "win32";

const pad = (n: number) => String(n).padStart(2, "0");

const captureId = (now: Date) =>
  `show-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${randomBytes(2).toString("hex")}`;

const dayFolder = (now: Date) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

const ID_PATTERN = /^show-\d{8}-\d{6}-[0-9a-f]{4}$/;

const runBuilder = (helper: string, dir: string, signal?: AbortSignal): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      helper,
      ["build", dir],
      { timeout: BUILD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim()));
          return;
        }
        resolve(stdout);
      },
    );
  });

export class ShowStellaController {
  private recording: Recording | null = null;
  private readonly pending = new Map<string, Pending>();
  private finishing = 0;
  private disposed = false;
  private readonly disposeAbort = new AbortController();
  private activeShortcut = "";
  private lastStartAt = 0;
  private pruned = false;
  private askedForInk = false;
  private introOpen = false;
  private introSeen: boolean | null = null;
  private reviewing: Review | null = null;
  private panel: ShowPanel | null = null;
  private cardStrings: ShowStellaCardStrings | null = null;
  private readonly sendWhenReady = new Map<string, string>();
  private readonly discarded = new Set<string>();
  private readonly outbox = new Map<
    string,
    { request: ShowStellaSendRequest; timer: NodeJS.Timeout; handedOver: boolean }
  >();

  constructor(private readonly options: ShowStellaControllerOptions) {}

  isActive(): boolean {
    return Boolean(this.recording || this.reviewing || this.finishing > 0 || this.pending.size > 0);
  }

  registerShortcut(): string {
    if (!supportedPlatform() || !resolveNativeHelperPath(HELPER)) return "";
    for (const shortcut of [SHORTCUT, FALLBACK_SHORTCUT]) {
      const result = applyShortcutRegistration({
        label: "Record screen",
        displayLabelKey: "desktop.shortcuts.recordScreen",
        requestedShortcut: shortcut,
        currentShortcut: this.activeShortcut,
        callback: () => void this.toggle(),
        onActiveShortcutChange: (active) => {
          this.activeShortcut = active;
        },
      });
      if (result.ok) break;
      console.warn("[show-stella]", result.error);
    }
    return this.activeShortcut;
  }

  status(): ShowStellaStatus {
    const shortcut = this.activeShortcut;
    if (!supportedPlatform()) return { available: false, reason: "platform", shortcut };
    if (!resolveNativeHelperPath(HELPER)) return { available: false, reason: "missing-helper", shortcut };
    return {
      available: true,
      recording: Boolean(this.recording),
      shortcut,
      inkAvailable: this.inkAvailable(),
    };
  }

  private inkAvailable(): boolean {
    return process.platform === "win32" || hasMacPermission("accessibility", false);
  }

  private root(): string | null {
    const data = this.options.getStellaDataDir();
    return data ? path.join(data, CAPTURES_DIR) : null;
  }

  async toggle(): Promise<boolean> {
    const current = this.recording;
    if (current) {
      if (performance.now() - this.lastStartAt < RESTART_GUARD_MS) return true;
      if (current.phase === "stopping") return true;
      void this.stop(false);
      return true;
    }
    // Record screen again while its intro is up starts it, as the intro's own button does.
    if (this.introOpen) return await this.answerIntro(true);
    if (this.status().available && !(await this.hasSeenIntro())) return this.openIntro();
    return await this.start();
  }

  /** The first-use intro as Stella's window should show it (read when the window mounts). */
  intro(): ShowStellaIntro {
    return { open: this.introOpen, asksScreenPermission: this.asksScreenPermission() };
  }

  /** The intro was answered: never shown on this computer again; `start` records now. */
  async answerIntro(start: boolean): Promise<boolean> {
    const wasOpen = this.introOpen;
    this.introOpen = false;
    if (wasOpen) this.sendIntro();
    await this.markIntroSeen();
    return start ? await this.start() : true;
  }

  private asksScreenPermission(): boolean {
    return process.platform === "darwin" && !hasMacPermission("screen", false);
  }

  private openIntro(): boolean {
    const full = this.options.getFullWindow() ?? this.options.ensureFullWindow();
    if (!full) return false;
    this.introOpen = true;
    this.options.showFullWindow();
    this.sendIntro();
    return true;
  }

  private sendIntro() {
    const full = this.options.getFullWindow();
    if (full && !full.isDestroyed()) showStellaIntro.send(full.webContents, this.intro());
  }

  private introSeenPath(): string | null {
    const data = this.options.getStellaDataDir();
    return data ? path.join(data, INTRO_SEEN_FILE) : null;
  }

  private async hasSeenIntro(): Promise<boolean> {
    if (this.introSeen !== null) return this.introSeen;
    const file = this.introSeenPath();
    // Nowhere to remember the answer: record straight away rather than ask every time.
    if (!file) return true;
    if (await fs.access(file).then(() => true, () => false)) return (this.introSeen = true);
    // Someone who has already recorded on this computer knows what it does.
    const root = this.root();
    const recorded = root
      ? await fs.readdir(root).then((names) => names.some((name) => DAY_FOLDER.test(name)), () => false)
      : false;
    if (recorded) {
      await this.markIntroSeen();
      return true;
    }
    return false;
  }

  private async markIntroSeen(): Promise<void> {
    this.introSeen = true;
    const file = this.introSeenPath();
    if (!file) return;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await fs.writeFile(file, `${JSON.stringify({ seenAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn("[show-stella] couldn't remember the intro was seen:", (error as Error)?.message);
    }
  }

  private async start(): Promise<boolean> {
    if (this.disposed) return false;
    const status = this.status();
    if (!status.available) return false;
    const root = this.root();
    if (!root) return false;
    if (process.platform === "darwin" && !hasMacPermission("screen", false)) {
      const { granted } = await requestMacPermission("screen");
      if (!granted) {
        await openMacPermissionSettings("screen");
        return false;
      }
    }
    if (process.platform === "darwin" && !this.askedForInk && !hasMacPermission("accessibility", false)) {
      this.askedForInk = true;
      void requestMacPermission("accessibility");
    }
    const overlay = this.options.getOverlay();
    if (!overlay) return false;
    if (this.reviewing) await this.review({ captureId: this.reviewing.id, action: "keep" });
    const now = new Date();
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const sources = await desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
      .catch(() => []);
    const source =
      sources.find((entry) => entry.display_id === String(display.id)) ??
      (sources.length === 1 ? sources[0] : undefined);
    if (!source) {
      console.warn("[show-stella] no capture source for display", display.id);
      return false;
    }
    if (this.recording || this.disposed) return Boolean(this.recording);

    const id = captureId(now);
    const dir = path.join(root, dayFolder(now), id);
    await fs.mkdir(path.join(dir, "stream"), { recursive: true, mode: 0o700 });
    if (this.disposed) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return false;
    }
    if (!this.pruned) {
      this.pruned = true;
      void this.prune(root);
    }

    const startedAtMs = Date.now();
    const startedTicks = performance.now();
    this.lastStartAt = startedTicks;
    const recording: Recording = {
      id,
      dir,
      startedAtMs,
      startedTicks,
      display,
      input: null,
      phase: "starting",
      discard: false,
      recorderStartedAtMs: null,
      video: null,
      videoName: null,
      videoFailed: false,
      videoBytesQueued: 0,
      videoWriteQueue: [],
      videoWaitingDrain: false,
      videoDrainWaiters: [],
      writes: new Set(),
      frameQueue: [],
      frameDrainWaiters: [],
      stopped: null,
      maxTimer: null,
      undoRegistered: false,
    };
    this.recording = recording;

    const inkEnabled = this.inkAvailable();
    const panel = this.nativePanel();
    const input = new ShowStellaInput({
      display: display.bounds,
      now: () => Math.round(performance.now() - startedTicks),
      toScreen:
        process.platform === "win32"
          ? (point) => screen.screenToDipPoint(point)
          : (point) => point,
      toOverlay: (point) => {
        const origin = overlay.getOverlayOrigin();
        return { x: point.x - origin.x, y: point.y - origin.y };
      },
      inkEnabled,
      onInk: (ink) => {
        if (ink.kind === "catch" && panel) return;
        overlay.sendShowStellaInk(ink);
      },
      onInkChanged: (hasInk) => this.setUndo(recording, hasInk),
      isMac: process.platform === "darwin",
    });
    recording.input = this.options.input.subscribeCapture((type, event) => input.handle(type, event))
      ? input
      : null;

    try {
      globalShortcut.register(DISCARD_SHORTCUT, () => void this.stop(true));
    } catch {}

    const bounds = display.bounds;
    const shown = await overlay.startShowStella({
      phase: "recording",
      captureId: id,
      startedAtMs,
      display: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      },
      inkAvailable: Boolean(recording.input) && inkEnabled,
      shortcut: this.activeShortcut,
      nativeControls: Boolean(panel),
      recorder: {
        captureId: id,
        sourceId: source.id,
        startedAtMs,
        display: { width: bounds.width, height: bounds.height, scaleFactor: display.scaleFactor },
        frameEdge: FRAME_EDGE,
        frameIntervalMs: FRAME_INTERVAL_MS,
        microphone: true,
      },
    });
    if (!shown || this.disposed) {
      await this.abandon(recording);
      return false;
    }
    if (panel && recording.input && inkEnabled) panel.arm(display.bounds);
    recording.phase = "recording";
    recording.maxTimer = setTimeout(() => void this.stop(false), MAX_DURATION_MS);
    return true;
  }

  private setUndo(recording: Recording, hasInk: boolean): void {
    if (this.recording !== recording) return;
    if (hasInk && !recording.undoRegistered) {
      try {
        recording.undoRegistered = globalShortcut.register(UNDO_SHORTCUT, () => {
          recording.input?.undo();
        });
      } catch {
        recording.undoRegistered = false;
      }
    } else if (!hasInk && recording.undoRegistered) {
      globalShortcut.unregister(UNDO_SHORTCUT);
      recording.undoRegistered = false;
    }
  }

  private releaseInput(recording: Recording): CaptureTimeline {
    if (recording.maxTimer) clearTimeout(recording.maxTimer);
    recording.maxTimer = null;
    if (recording.undoRegistered) globalShortcut.unregister(UNDO_SHORTCUT);
    recording.undoRegistered = false;
    globalShortcut.unregister(DISCARD_SHORTCUT);
    // The Show Stella shortcut can be lost while Escape was registered over it.
    if (this.activeShortcut && !globalShortcut.isRegistered(this.activeShortcut)) {
      const shortcut = this.activeShortcut;
      this.activeShortcut = "";
      applyShortcutRegistration({
        label: "Record screen",
        displayLabelKey: "desktop.shortcuts.recordScreen",
        requestedShortcut: shortcut,
        currentShortcut: "",
        callback: () => void this.toggle(),
        onActiveShortcutChange: (active) => {
          this.activeShortcut = active;
        },
      });
    }
    this.options.input.unsubscribeCapture();
    this.panel?.arm(null);
    this.panel?.setHit("done", null);
    return recording.input?.finish() ?? { strokes: [], events: [], cursor: [] };
  }

  async stop(discard: boolean): Promise<void> {
    this.finishing += 1;
    try {
      await this.stopRecording(discard);
    } finally {
      this.finishing -= 1;
    }
  }

  private async stopRecording(discard: boolean): Promise<void> {
    const recording = this.recording;
    if (!recording || recording.phase === "stopping") return;
    recording.phase = "stopping";
    recording.discard = discard;
    const durationMs = Math.round(performance.now() - recording.startedTicks);
    const quiet = !this.stellaInFront();
    const timeline = this.releaseInput(recording);
    const overlay = this.options.getOverlay();
    overlay?.showStellaFinishing(recording.id);
    const result = await new Promise<ShowStellaRecorderResult | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), RECORDER_STOP_TIMEOUT_MS);
      recording.stopped = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      overlay?.stopShowStellaRecorder(recording.id);
    });
    const shouldDiscard = discard || recording.discard || this.disposed;
    if (shouldDiscard) {
      recording.discard = true;
      recording.frameQueue.length = 0;
      recording.videoWriteQueue.length = 0;
      if (recording.video) {
        recording.video.destroy();
        recording.video = null;
      }
      await Promise.allSettled([...recording.writes]);
      if (this.recording === recording) this.recording = null;
      overlay?.endShowStella();
      await fs.rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    await this.drainFrameWrites(recording);
    const videoFlushed = await this.finishVideoStream(recording);
    if (this.recording === recording) this.recording = null;
    if (this.disposed || recording.discard) {
      overlay?.endShowStella();
      await fs.rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    if (recording.videoName) {
      const videoPath = path.join(recording.dir, recording.videoName);
      const videoComplete =
        videoFlushed &&
        !recording.videoFailed &&
        Boolean(result?.videoMimeType) &&
        recording.videoBytesQueued > 0 &&
        (await fs
          .stat(videoPath)
          .then((st) => st.isFile() && st.size === recording.videoBytesQueued)
          .catch(() => false));
      if (!videoComplete) {
        console.warn("[show-stella] removing incomplete video file:", recording.videoName);
        await fs.rm(videoPath, { force: true }).catch(() => undefined);
        recording.videoName = null;
      }
    }
    let hasAudio = false;
    if (result?.wav && result.wav.byteLength > 44) {
      await fs.writeFile(path.join(recording.dir, "audio.wav"), Buffer.from(result.wav), { mode: 0o600 });
      hasAudio = true;
    }
    const frames = await fs.readdir(path.join(recording.dir, "stream")).catch(() => []);
    if (frames.length === 0) {
      overlay?.endShowStella();
      console.warn("[show-stella] recording has no frames:", result?.error ?? "recorder did not answer");
      await fs.rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    const bounds = recording.display.bounds;
    const timelineJson = {
      id: recording.id,
      createdAtMs: recording.startedAtMs,
      durationMs,
      target: {
        mode: "display",
        displayId: recording.display.id,
        frame: {
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          scale: recording.display.scaleFactor,
        },
      },
      ...timeline,
      ...(recording.videoName ? { video: recording.videoName } : {}),
      ...(hasAudio ? { audio: "audio.wav" } : {}),
    };
    await fs.writeFile(path.join(recording.dir, "timeline.json"), JSON.stringify(timelineJson), {
      mode: 0o600,
    });
    const pending: Pending = { id: recording.id, dir: recording.dir, durationMs, hasAudio };
    this.pending.set(recording.id, pending);
    if (quiet && overlay) {
      this.reviewing = {
        id: recording.id,
        dir: recording.dir,
        durationMs,
        display: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        top: recording.display.workArea.y,
        capture: null,
        timer: null,
        engaged: false,
        typing: false,
        readyAt: null,
        keepTimer: null,
      };
      if (this.panel && this.cardStrings) overlay.endShowStella();
      await this.showReview();
    } else {
      overlay?.endShowStella();
      this.options.captureService.upsertShowCapture(
        { id: recording.id, status: "preparing", durationMs, dir: recording.dir },
        { add: true },
      );
      this.options.showFullWindow();
    }
    this.requestTranscript(pending);
  }

  private stellaInFront(): boolean {
    const focused = BrowserWindow.getFocusedWindow();
    if (!focused || focused.isDestroyed()) return false;
    return focused.webContents !== this.options.getOverlay()?.getWebContents();
  }

  private requestTranscript(pending: Pending): void {
    const full = this.options.getFullWindow() ?? this.options.ensureFullWindow();
    if (!full || full.isDestroyed()) {
      void this.build(pending.id, {
        source: "none",
        text: "",
        segments: [],
        words: [],
        missing: { reason: t("desktop.showStella.windowUnavailable") },
      });
      return;
    }
    if (!full.webContents.isLoading()) {
      showStellaRecorded.send(full.webContents, {
        captureId: pending.id,
        durationMs: pending.durationMs,
        hasAudio: pending.hasAudio,
      });
    }
  }

  pendingRecordings(): { recordings: ShowStellaRecorded[]; sends: ShowStellaSendRequest[] } {
    return {
      recordings: [...this.pending.values()]
        .filter((pending) => !this.discarded.has(pending.id))
        .map((pending) => ({
          captureId: pending.id,
          durationMs: pending.durationMs,
          hasAudio: pending.hasAudio,
        })),
      sends: [...this.outbox.values()]
        .filter((entry) => !entry.handedOver)
        .map((entry) => {
          entry.handedOver = true;
          return entry.request;
        }),
    };
  }

  private async showReview(): Promise<void> {
    const review = this.reviewing;
    const overlay = this.options.getOverlay();
    if (!review || !overlay) return;
    const capture = review.capture;
    if (capture && !review.timer) {
      review.timer = setTimeout(() => {
        void this.review({ captureId: review.id, action: "keep" });
      }, REVIEW_SAFETY_MS);
    }
    const strings = this.cardStrings;
    if (this.panel && strings) {
      const failed = capture !== null && capture.status !== "ready";
      this.panel.showCard({
        x: review.display.x + review.display.width / 2,
        y: review.top + CARD_TOP,
        title: strings.title.replace("{duration}", clock(review.durationMs)),
        status: !capture ? strings.preparing : failed ? strings.failed : null,
        image: capture?.contactSheet?.path ?? null,
        sendEnabled: !failed,
        strings: { note: strings.note, send: strings.send, open: strings.open, discard: strings.discard },
      });
      this.scheduleKeep(review);
      return;
    }
    const state: ShowStellaReviewState = {
      phase: "review",
      captureId: review.id,
      durationMs: review.durationMs,
      display: review.display,
      status: capture ? (capture.status === "ready" ? "ready" : "failed") : "preparing",
      ...(capture?.contactSheet
        ? {
            preview: capture.contactSheet.previewUrl,
            previewWidth: capture.contactSheet.width,
            previewHeight: capture.contactSheet.height,
          }
        : {}),
    };
    await overlay.startShowStella(state);
  }

  private nativePanel(): ShowPanel | null {
    if (!ShowPanel.available()) return null;
    this.panel ??= new ShowPanel((event) => this.onPanelEvent(event));
    return this.panel;
  }

  overlayInfo(info: ShowStellaOverlayInfo): void {
    this.cardStrings = info.strings;
    const recording = this.recording;
    if (recording && recording.id === info.captureId && recording.phase === "recording") {
      this.panel?.setHit("done", info.done);
    }
  }

  private onPanelEvent(event: PanelEvent): void {
    const review = this.reviewing;
    switch (event.event) {
      case "hit":
        if (event.id === "done" && this.recording?.phase === "recording") void this.stop(false);
        return;
      case "card":
        if (!review) return;
        void this.review(
          event.action === "send"
            ? { captureId: review.id, action: "send", note: event.note }
            : { captureId: review.id, action: event.action },
        );
        return;
      case "engaged":
        if (!review) return;
        review.engaged = event.on;
        review.typing = event.typing ?? event.on;
        this.scheduleKeep(review);
        return;
      default:
        return;
    }
  }

  private scheduleKeep(review: Review): void {
    if (review.keepTimer) clearTimeout(review.keepTimer);
    review.keepTimer = null;
    if (!review.capture || review.typing) return;
    review.readyAt ??= performance.now();
    const wait = review.engaged
      ? Math.max(KEEP_AFTER_MS, review.readyAt + HOVER_HOLD_MAX_MS - performance.now())
      : KEEP_AFTER_MS;
    review.keepTimer = setTimeout(() => {
      void this.review({ captureId: review.id, action: "keep" });
    }, wait);
  }

  setReviewFocusable(focusable: boolean): void {
    if (this.reviewing) this.options.getOverlay()?.setShowStellaFocusable(focusable);
  }

  async review(action: ShowStellaReviewAction): Promise<boolean> {
    const review = this.reviewing;
    if (!review || review.id !== action.captureId) return false;
    if (review.timer) clearTimeout(review.timer);
    if (review.keepTimer) clearTimeout(review.keepTimer);
    this.reviewing = null;
    this.panel?.hideCard();
    this.options.getOverlay()?.endShowStella();
    const capture =
      review.capture ??
      ({ id: review.id, status: "preparing", durationMs: review.durationMs, dir: review.dir } as const);
    switch (action.action) {
      case "discard":
        if (this.pending.has(review.id)) this.discarded.add(review.id);
        await fs.rm(review.dir, { recursive: true, force: true }).catch(() => undefined);
        return true;
      case "send":
        if (review.capture) void this.dispatchSend(review.capture, action.note);
        else this.sendWhenReady.set(review.id, action.note);
        return true;
      case "open":
        this.options.captureService.upsertShowCapture(capture, { add: true });
        this.options.showFullWindow();
        return true;
      case "keep":
        this.options.captureService.upsertShowCapture(capture, { add: true });
        return true;
    }
  }

  private dispatchSend(capture: ShowCaptureAttachment, note: string): void {
    if (capture.status !== "ready") {
      this.options.captureService.upsertShowCapture(capture, { add: true });
      return;
    }
    const request: ShowStellaSendRequest = {
      requestId: randomBytes(8).toString("hex"),
      capture,
      note: note.trim(),
    };
    const timer = setTimeout(() => this.sent(request.requestId, false), SEND_TIMEOUT_MS);
    const entry = { request, timer, handedOver: false };
    this.outbox.set(request.requestId, entry);
    const full = this.options.getFullWindow() ?? this.options.ensureFullWindow();
    if (full && !full.isDestroyed() && !full.webContents.isLoading()) {
      entry.handedOver = true;
      showStellaSend.send(full.webContents, request);
    }
  }

  sent(requestId: string, ok: boolean): void {
    const entry = this.outbox.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.outbox.delete(requestId);
    if (!ok) this.options.captureService.upsertShowCapture(entry.request.capture, { add: true });
  }

  private deliver(capture: ShowCaptureAttachment): void {
    if (this.disposed || this.discarded.delete(capture.id)) {
      void fs.rm(capture.dir, { recursive: true, force: true }).catch(() => undefined);
      return;
    }
    const review = this.reviewing;
    if (review && review.id === capture.id) {
      review.capture = capture;
      void this.showReview();
      return;
    }
    const note = this.sendWhenReady.get(capture.id);
    if (note !== undefined) {
      this.sendWhenReady.delete(capture.id);
      this.dispatchSend(capture, note);
      return;
    }
    this.options.captureService.upsertShowCapture(capture);
  }

  private async abandon(recording: Recording): Promise<void> {
    this.releaseInput(recording);
    this.options.getOverlay()?.endShowStella();
    if (this.recording === recording) this.recording = null;
    await fs.rm(recording.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private current(captureId: string): Recording | null {
    const recording = this.recording;
    return recording && recording.id === captureId ? recording : null;
  }

  recorderStarted(captureId: string, atMs: number): void {
    const recording = this.current(captureId);
    if (recording) recording.recorderStartedAtMs = atMs;
  }

  recorderFailed(captureId: string, message: string): void {
    const recording = this.current(captureId);
    if (!recording) return;
    console.warn("[show-stella] recorder failed:", message);
    if (recording.phase === "stopping") {
      recording.stopped?.({ captureId, wav: null, videoMimeType: null, error: message });
      return;
    }
    void this.stop(true);
  }

  recorderStopped(result: ShowStellaRecorderResult): void {
    this.current(result.captureId)?.stopped?.(result);
  }

  frame(captureId: string, t: number, jpeg: ArrayBuffer): void {
    const recording = this.current(captureId);
    if (!recording || recording.discard || this.disposed || !Number.isFinite(t) || t < 0 || jpeg.byteLength === 0) return;
    recording.frameQueue.push({ t, jpeg });
    this.pumpFrameWrites(recording);
  }

  private pumpFrameWrites(recording: Recording): void {
    while (!recording.discard && !this.disposed && recording.writes.size < MAX_PENDING_FRAME_WRITES && recording.frameQueue.length > 0) {
      const item = recording.frameQueue.shift()!;
      const file = path.join(recording.dir, "stream", `${String(Math.round(item.t)).padStart(7, "0")}.jpg`);
      const write = fs.writeFile(file, Buffer.from(item.jpeg), { mode: 0o600 }).catch(() => undefined);
      recording.writes.add(write);
      void write.finally(() => {
        recording.writes.delete(write);
        this.pumpFrameWrites(recording);
        this.resolveFrameWriteDrain(recording);
      });
    }
    this.resolveFrameWriteDrain(recording);
  }

  private resolveFrameWriteDrain(recording: Recording): void {
    if (recording.writes.size === 0 && (recording.discard || this.disposed || recording.frameQueue.length === 0)) {
      const waiters = recording.frameDrainWaiters;
      recording.frameDrainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private drainFrameWrites(recording: Recording): Promise<void> {
    if (recording.writes.size === 0 && (recording.discard || this.disposed || recording.frameQueue.length === 0)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      recording.frameDrainWaiters.push(resolve);
      this.pumpFrameWrites(recording);
    });
  }

  videoChunk(captureId: string, chunk: ArrayBuffer, mimeType: string | null): void {
    const recording = this.current(captureId);
    if (!recording || recording.discard || this.disposed || recording.videoFailed || chunk.byteLength === 0) return;
    if (!recording.video) {
      const ext = mimeType?.includes("mp4") ? "mp4" : "webm";
      recording.videoName = `recording.${ext}`;
      const stream = createWriteStream(path.join(recording.dir, recording.videoName), { mode: 0o600 });
      stream.on("error", (error) => {
        recording.videoFailed = true;
        recording.videoWriteQueue.length = 0;
        recording.videoWaitingDrain = false;
        console.warn("[show-stella] video write failed:", error.message);
        stream.destroy();
        this.resolveVideoDrain(recording);
      });
      recording.video = stream;
    }
    const buf = Buffer.from(chunk);
    recording.videoBytesQueued += buf.byteLength;
    recording.videoWriteQueue.push(buf);
    this.pumpVideoWrites(recording);
  }

  private pumpVideoWrites(recording: Recording): void {
    const stream = recording.video;
    if (!stream || recording.videoFailed || recording.discard || this.disposed || recording.videoWaitingDrain) {
      this.resolveVideoDrain(recording);
      return;
    }
    while (recording.videoWriteQueue.length > 0 && !recording.videoFailed && !recording.discard && !this.disposed) {
      const buf = recording.videoWriteQueue.shift()!;
      const ok = stream.write(buf);
      if (!ok) {
        recording.videoWaitingDrain = true;
        stream.once("drain", () => {
          recording.videoWaitingDrain = false;
          this.pumpVideoWrites(recording);
        });
        return;
      }
    }
    this.resolveVideoDrain(recording);
  }

  private resolveVideoDrain(recording: Recording): void {
    if (recording.videoFailed || recording.discard || this.disposed || (!recording.videoWaitingDrain && recording.videoWriteQueue.length === 0)) {
      const waiters = recording.videoDrainWaiters;
      recording.videoDrainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async finishVideoStream(recording: Recording): Promise<boolean> {
    const stream = recording.video;
    if (!stream) return false;
    if (!recording.videoFailed && (recording.videoWaitingDrain || recording.videoWriteQueue.length > 0)) {
      await new Promise<void>((resolve) => {
        recording.videoDrainWaiters.push(resolve);
        this.pumpVideoWrites(recording);
      });
    }
    if (recording.videoFailed || recording.discard || this.disposed) {
      stream.destroy();
      recording.video = null;
      return false;
    }
    const ok = await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (value: boolean) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      stream.once("finish", () => done(!recording.videoFailed));
      stream.once("error", () => done(false));
      stream.once("close", () => done(!recording.videoFailed && stream.writableFinished));
      stream.end();
    });
    recording.video = null;
    return ok && !recording.videoFailed;
  }

  async readAudio(captureId: string): Promise<ArrayBuffer | null> {
    const pending = this.pending.get(captureId);
    if (!pending?.hasAudio) return null;
    const bytes = await fs.readFile(path.join(pending.dir, "audio.wav")).catch(() => null);
    if (!bytes) return null;
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async build(captureId: string, transcript: ShowStellaTranscript): Promise<ShowStellaBuildResult> {
    this.finishing += 1;
    try {
      return await this.buildCapture(captureId, transcript);
    } finally {
      this.finishing -= 1;
    }
  }

  private async buildCapture(
    captureId: string,
    transcript: ShowStellaTranscript,
  ): Promise<ShowStellaBuildResult> {
    const pending = this.pending.get(captureId);
    if (this.disposed || !pending || !ID_PATTERN.test(captureId)) {
      return { ok: false, captureId, error: t("desktop.showStella.notWaiting") };
    }
    this.pending.delete(captureId);
    if (this.discarded.delete(captureId)) {
      await fs.rm(pending.dir, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, captureId, error: t("desktop.showStella.discarded") };
    }
    const helper = resolveNativeHelperPath(HELPER);
    try {
      if (!helper) throw new Error(t("desktop.showStella.notInstalled"));
      await fs.writeFile(path.join(pending.dir, "transcript.json"), JSON.stringify(transcript), {
        mode: 0o600,
      });
      if (this.disposed) return { ok: false, captureId, error: "Controller disposed." };
      const out = JSON.parse(await runBuilder(helper, pending.dir, this.disposeAbort.signal)) as {
        summary: string;
        contactSheet: string;
        contactSheetWidth: number;
        contactSheetHeight: number;
        frames: string[];
      };
      if (this.disposed) return { ok: false, captureId, error: "Controller disposed." };
      const sheetBytes = await fs.readFile(out.contactSheet).catch(() => null);
      if (this.disposed) return { ok: false, captureId, error: "Controller disposed." };
      const image = sheetBytes ? nativeImage.createFromBuffer(sheetBytes) : nativeImage.createEmpty();
      const previewImage =
        image.isEmpty() || image.getSize().width <= PREVIEW_WIDTH
          ? image
          : image.resize({ width: PREVIEW_WIDTH, quality: "good" });
      const preview = previewImage.isEmpty()
        ? ""
        : `data:image/jpeg;base64,${previewImage.toJPEG(82).toString("base64")}`;
      const video = await this.videoOf(pending.dir);
      const said = transcript.text.trim();
      this.deliver({
        id: captureId,
        status: "ready",
        durationMs: pending.durationMs,
        dir: pending.dir,
        contactSheet: {
          path: out.contactSheet,
          previewUrl: preview,
          width: out.contactSheetWidth,
          height: out.contactSheetHeight,
        },
        summary: out.summary,
        moments: out.frames.length,
        ...(said
          ? { said: said.length > SAID_PREVIEW_CHARS ? `${said.slice(0, SAID_PREVIEW_CHARS - 1)}…` : said }
          : {}),
        ...(video ? { video } : {}),
      });
      return { ok: true, captureId };
    } catch (error) {
      if (this.disposed) {
        return { ok: false, captureId, error: "Controller disposed." };
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[show-stella] build failed:", message);
      this.deliver({
        id: captureId,
        status: "failed",
        durationMs: pending.durationMs,
        dir: pending.dir,
        error: message,
      });
      return { ok: false, captureId, error: message };
    }
  }

  private async videoOf(dir: string): Promise<ShowCaptureAttachment["video"] | null> {
    for (const [name, mimeType] of [
      ["recording.mp4", "video/mp4"],
      ["recording.webm", "video/webm"],
    ] as const) {
      const stat = await fs.stat(path.join(dir, name)).catch(() => null);
      if (stat?.isFile() && stat.size > 0) {
        return { path: path.join(dir, name), name, size: stat.size, mimeType };
      }
    }
    return null;
  }

  private async prune(root: string): Promise<void> {
    const now = Date.now();
    const days = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const day of days) {
      if (!day.isDirectory()) continue;
      const dayDir = path.join(root, day.name);
      const captures = await fs.readdir(dayDir, { withFileTypes: true }).catch(() => []);
      for (const capture of captures) {
        if (!capture.isDirectory() || !ID_PATTERN.test(capture.name)) continue;
        if (capture.name === this.recording?.id || this.pending.has(capture.name)) continue;
        const dir = path.join(dayDir, capture.name);
        const stat = await fs.stat(dir).catch(() => null);
        if (!stat) continue;
        const age = now - stat.birthtimeMs;
        if (age > CAPTURE_KEEP_MS) {
          await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        } else if (age > RECORDING_KEEP_MS) {
          for (const name of ["stream", "recording.mp4", "recording.webm", "audio.wav"]) {
            await fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }
      const left = await fs.readdir(dayDir).catch(() => ["?"]);
      if (left.length === 0) await fs.rmdir(dayDir).catch(() => undefined);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.disposeAbort.abort();
    if (this.reviewing?.timer) clearTimeout(this.reviewing.timer);
    if (this.reviewing?.keepTimer) clearTimeout(this.reviewing.keepTimer);
    this.reviewing = null;
    this.panel?.dispose();
    this.panel = null;
    for (const entry of this.outbox.values()) clearTimeout(entry.timer);
    this.outbox.clear();
    this.pending.clear();
    this.sendWhenReady.clear();
    this.discarded.clear();
    const recording = this.recording;
    if (recording) {
      const alreadyStopping = recording.phase === "stopping";
      recording.discard = true;
      recording.frameQueue.length = 0;
      recording.videoWriteQueue.length = 0;
      this.releaseInput(recording);
      recording.video?.destroy();
      recording.video = null;
      this.resolveVideoDrain(recording);
      this.resolveFrameWriteDrain(recording);
      const overlay = this.options.getOverlay();
      overlay?.stopShowStellaRecorder(recording.id);
      overlay?.endShowStella();
      recording.stopped?.(null);
      recording.stopped = null;
      this.recording = null;
      if (!alreadyStopping) {
        void Promise.allSettled([...recording.writes]).then(() =>
          fs.rm(recording.dir, { recursive: true, force: true }).catch(() => undefined),
        );
      }
    }
    if (this.activeShortcut) globalShortcut.unregister(this.activeShortcut);
    this.activeShortcut = "";
  }
}
