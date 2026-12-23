import { linuxStorageUnavailable } from "@stella/node-shared/shared/protected-storage";
import { retainingHost } from "../host/services/retained-host.ts";
import { app, type BrowserWindow } from "../host/platform/index.ts";
import { launcherVault, type LauncherStartupPhase } from "../host/kernel/platform-vault.ts";
import { runAsKernel } from "../host/kernel/host-scope.ts";
import { nativeClearTimeout, nativeSetTimeout } from "../host/kernel/native-timers.ts";
import { openFdSocket } from "../host/platform/fd-socket.ts";
import { slotsFileOf, updateReleaseSlots, type ReleaseSlotsState } from "./services/app-source/release-slots.js";
import { thrownInUi } from "../host/services/renderer-errors.ts";
import type { RestoreOutcome } from "./services/auth-service.js";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { fstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { git, gitRaw } from "@stella/node-shared/app-source/git.js";
import { hybridVerify } from "@stella/contracts/pq-hybrid";
import { isPeerDisconnectError } from "@stella/node-shared/observability/error-fields";
import { getMainLogger } from "./observability/main-logger.js";
import { t } from "./services/i18n-service.js";

export const LAUNCHER_RELAUNCH_EXIT_CODE = 75;
const SIGNED_NOTES_REF = "stella-signed";
const HYBRID_NOTES_REF = "stella-signed-hybrid";
const HYBRID_TREE_LABEL = "stella-launcher-tree";
const SIGN_TIMEOUT_MS = 30_000;
const PAINTED_READY_GRACE_MS = 10_000;
const RECONNECT_FIRST_MS = 250;
const RECONNECT_MAX_MS = 5_000;
const TURN_CHECK_MS = 5_000;
const STARTUP_PHASES: LauncherStartupPhase[] = ["host-connected", "window-painted", "ready"];

type PendingSign = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

/** The launcher serves one connection per run: the in-engine host keeps it across VM generations (and hibernation) by this name. */
const LAUNCHER_CHANNEL = "launcher";
type KeepingSocket = typeof net.Socket & { kept?: (name: string) => net.Socket | null };

let nextSignId = 1;
const pendingSigns = new Map<number, PendingSign>();

/** Windows: the launcher's named pipe, dialled again for the life of the run. */
const launcherPipe = (): string | null => process.env.STELLA_LAUNCHER_PIPE?.trim() || null;
/** STELLA_LAUNCHER_SPAWN_GEN as the supervisor gave it to this spawn (a positive integer; the Rust supervisor reads it back as a number). */
const spawnGen = (): number | undefined => {
  const gen = Number(process.env.STELLA_LAUNCHER_SPAWN_GEN);
  return Number.isSafeInteger(gen) && gen > 0 ? gen : undefined;
};
const hostId = () => Number(process.env.STELLA_RUNE_RETAINED_HOST_ID) || 0;
const liveSupervisor = () => process.env.STELLA_SUPERVISOR_LIVE === "1";
const statusFile = (): string | null => {
  const file = process.env.STELLA_LAUNCHER_STATUS_FILE?.trim();
  if (!file) return null;
  return liveSupervisor() && launcherVault.live ? `${file.slice(0, -5)}.g${launcherVault.live}.json` : file;
};
const generation = () => ({ spawnGen: spawnGen(), live: launcherVault.live });
/** macOS and Linux: where the launcher (C or the Rust supervisor) listens for the host again after the fd-3 channel is lost. */
const launcherSocket = (): string | null =>
  process.platform === "win32" ? null : process.env.STELLA_LAUNCHER_SOCKET?.trim() || null;

const detectLauncher = (): boolean => {
  if (process.env.STELLA_LAUNCHER !== "1") return false;
  if (launcherPipe() || process.platform === "win32") {
    return Boolean(launcherPipe());
  }
  if (hostId()) {
    launcherVault.fdChannelTaken = true;
    return Boolean(launcherSocket());
  }
  let fdSocket = false;
  try {
    fdSocket = fstatSync(3).isSocket();
  } catch {}
  if (fdSocket) return true;
  // A launcher whose spawn chain can't hand down fd 3 (a sandbox, an exec wrapper) names only its socket: connect there
  // from the first open, as after a lost fd-3 channel.
  if (!launcherSocket()) return false;
  launcherVault.fdChannelTaken = true;
  return true;
};

export const isLauncherPresent = (): boolean => (launcherVault.present ??= detectLauncher());

const send = (message: Record<string, unknown>): boolean => {
  const ch = launcherVault.channel;
  if (!ch || ch.destroyed) return false;
  launcherVault.lastWrite = new Promise((resolve) => ch.write(`${JSON.stringify({ ...message, ...generation() })}\n`, () => resolve()));
  return true;
};

const reportStartupPhase = (phase: "host-connected" | "window-painted") => {
  if (process.env.STELLA_LAUNCHER_STARTUP_INFO === "1") send({ op: "startup", phase });
};

/**
 * Launcher status file: the contract every launcher (Windows, macOS, Linux) reads at its ready timeout, so a Stella
 * that started is never ended for a silent channel. Path: STELLA_LAUNCHER_STATUS_FILE (the launcher's
 * `<root>/run/start-<launcher pid>-…json`, one per start, removed when that start ends). Written whole by rename:
 *   { "pid": number,          // the host process that wrote it
 *     "phase": "host-connected" | "window-painted" | "ready" | "failed",   // furthest startup phase, never goes back
 *     "channel": string,      // "connecting" | "connected" | "closed" | "<errno code>: <message>"
 *     "turn": boolean,        // a reply was running at the last look (checked every 5 s until the window painted)
 *     "spawnGen"?: number,    // STELLA_LAUNCHER_SPAWN_GEN as the supervisor gave it to this spawn: a record from another
 *                             // spawn (an orphan host, a file that couldn't be deleted) is never taken for this one
 *     "live"?: number,       // generation within the spawn; each gets its own <start>.g<id>.json after a live switch
 *     "error"?: string,       // with phase "failed": startup failed for good after the window painted (a dead runtime),
 *                             // so the supervisor recovers instead of waiting on a painted window
 *     "at": string }          // ISO time of this write; the file's mtime is what launchers check for freshness
 * Launchers: ready or window-painted = started (taken as ready); turn true with an mtime under 30 s old = started;
 * host-connected = one more ready timeout; nothing = not started (restart the same version once, then go back).
 * Fields may be added; existing ones keep their meaning.
 */
const writeStatus = () => {
  const file = statusFile();
  if (!file || (!launcherVault.phase && !launcherVault.startupError)) return;
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(
      temp,
      JSON.stringify({
        pid: process.pid,
        phase: launcherVault.startupError ? "failed" : launcherVault.phase,
        channel: launcherVault.channelState,
        turn: launcherVault.turn,
        ...generation(),
        ...(launcherVault.startupError ? { error: launcherVault.startupError } : {}),
        at: new Date().toISOString(),
      }),
    );
    renameSync(temp, file);
  } catch {}
};

/** Until the window has painted (which already counts as started), the status file says whether a reply is running. */
const watchTurns = () => {
  if (launcherVault.turnTimer || !launcherVault.turnProbe || !statusFile()) return;
  if (rank(launcherVault.phase) >= rank("window-painted") && !launcherVault.turn) return;
  launcherVault.turnTimer = runAsKernel(() =>
    nativeSetTimeout(() => {
      const probe = launcherVault.turnProbe;
      void (probe ? probe() : Promise.resolve(false))
        .catch(() => false)
        .then((turn) => {
          launcherVault.turnTimer = null;
          if (turn || turn !== launcherVault.turn) {
            launcherVault.turn = turn;
            writeStatus();
          }
          watchTurns();
        });
    }, TURN_CHECK_MS),
  );
  launcherVault.turnTimer.unref?.();
};

/** Tells the launcher's status file when a reply is running (main/bootstrap/ipc.js hands in the runtime's answer). */
export const setLauncherTurnProbe = (probe: () => Promise<boolean>) => {
  launcherVault.turnProbe = probe;
  if (isLauncherPresent()) watchTurns();
};

const rank = (phase: LauncherStartupPhase | null) => (phase ? STARTUP_PHASES.indexOf(phase) : -1);

const notePhase = (phase: LauncherStartupPhase) => {
  if (launcherVault.phase === null) {
    try {
      const saved = JSON.parse(readFileSync(statusFile() ?? "", "utf8")) as { pid?: number; phase?: LauncherStartupPhase; spawnGen?: number; live?: number };
      if (saved.pid === process.pid && saved.spawnGen === spawnGen() && (saved.live ?? 0) === launcherVault.live && rank(saved.phase ?? null) >= 0) {
        launcherVault.phase = saved.phase!;
      }
    } catch {}
  }
  if (rank(phase) <= rank(launcherVault.phase)) return;
  launcherVault.phase = phase;
  writeStatus();
};

const noteChannel = (state: string) => {
  if (launcherVault.channelState === state) return;
  launcherVault.channelState = state;
  writeStatus();
};

const replayStartup = () => {
  reportStartupPhase("host-connected");
  if (rank(launcherVault.phase) >= rank("window-painted")) reportStartupPhase("window-painted");
  if (launcherVault.readySent && !launcherVault.startupError) send({ op: "ready" });
};

const handleMessage = (message: Record<string, unknown>) => {
  if (message.op === "__channel-closed") {
    rejectAllPending("The launcher channel closed.");
    return;
  }
  if (message.op === "sign-result") {
    const pending = pendingSigns.get(Number(message.id));
    if (!pending) return;
    pendingSigns.delete(Number(message.id));
    clearTimeout(pending.timer);
    if (message.ok === true) pending.resolve();
    else pending.reject(new Error(String(message.error ?? "The launcher refused to sign.")));
    return;
  }
  if (message.op === "quit") {
    app.quit();
    return;
  }
  if (message.op === "focus") {
    const url = typeof message.url === "string" && message.url ? message.url : null;
    const activationToken = typeof message.token === "string" && message.token ? message.token : undefined;
    let answered = false;
    const onRestored = (outcome: RestoreOutcome) => {
      if (answered) return;
      answered = true;
      if (outcome !== "focused") console.warn(`[launcher] reopened, but the window wasn't focused (${outcome})`);
      send({ op: "focused", focused: outcome === "focused", ...(outcome === "pending" ? { pending: true } : {}) });
    };
    app.emit("second-instance", { preventDefault() {} }, url ? [url] : [], process.cwd(), { activationToken, onRestored });
  }
};

const rejectAllPending = (reason: string) => {
  for (const [id, pending] of pendingSigns) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
    pendingSigns.delete(id);
  }
};

export const detachLauncherGeneration = () => {
  if (launcherVault.activeHandler === handleMessage) {
    launcherVault.setHandler(null);
  }
  rejectAllPending("Host generation swapped.");
};

const reconnectWanted = () =>
  Boolean(launcherPipe() || launcherSocket()) && isLauncherPresent() && !launcherVault.exiting && !launcherVault.relaunching;

const scheduleReconnect = () => {
  if (launcherVault.reconnectTimer || !reconnectWanted()) return;
  const attempt = ++launcherVault.reconnectAttempt;
  const delay = Math.min(RECONNECT_FIRST_MS * 2 ** Math.min(attempt - 1, 10), RECONNECT_MAX_MS);
  launcherVault.reconnectTimer = runAsKernel(() =>
    nativeSetTimeout(() => {
      launcherVault.reconnectTimer = null;
      if (!launcherVault.channel && reconnectWanted()) openChannel();
    }, delay),
  );
  launcherVault.reconnectTimer.unref?.();
};

const channelLost = (socket: net.Socket | ReturnType<typeof openFdSocket>) => {
  if (launcherVault.channel !== socket) return;
  launcherVault.channel = null;
  launcherVault.buffered = "";
  if (!socket.destroyed) socket.destroy();
  launcherVault.dispatchMessage({ op: "__channel-closed" });
  scheduleReconnect();
};

const openChannel = () => {
  if (launcherVault.reconnectTimer) nativeClearTimeout(launcherVault.reconnectTimer);
  launcherVault.reconnectTimer = null;
  runAsKernel(() => {
    const held = (net.Socket as KeepingSocket).kept?.(LAUNCHER_CHANNEL) ?? null;
    const kept = held && !held.destroyed ? held : null;
    // Windows: the launcher's named pipe, every time. macOS/Linux: the inherited fd-3 socket the first time, then the
    // launcher's reconnect socket (an fd can't be opened again once its stream ended).
    const pipe = launcherPipe() ?? (launcherVault.fdChannelTaken ? launcherSocket() : null);
    if (!kept && !pipe && launcherVault.fdChannelTaken) {
      scheduleReconnect();
      return;
    }
    if (!kept && !pipe) launcherVault.fdChannelTaken = true;
    const socket = kept ?? (pipe ? net.connect(pipe) : openFdSocket(3));
    if (!kept) (socket as net.Socket & { keep?: (name: string) => boolean }).keep?.(LAUNCHER_CHANNEL);
    launcherVault.channel = socket;
    launcherVault.buffered = "";
    socket.setEncoding("utf8");
    const connected = () => {
      if (launcherVault.channel !== socket) return;
      const attempt = launcherVault.reconnectAttempt;
      if (launcherVault.channelConnects++ > 0 || attempt > 0) {
        console.warn(`[launcher] channel connected again after ${attempt} attempt(s)`);
        getMainLogger()?.process("launcher.channel-reconnected", { attempt, connects: launcherVault.channelConnects, phase: launcherVault.phase });
      }
      launcherVault.reconnectAttempt = 0;
      noteChannel("connected");
      replayStartup();
    };
    socket.on("data", (chunk: string) => {
      launcherVault.buffered += chunk;
      let newline = launcherVault.buffered.indexOf("\n");
      while (newline >= 0) {
        const line = launcherVault.buffered.slice(0, newline).trim();
        launcherVault.buffered = launcherVault.buffered.slice(newline + 1);
        newline = launcherVault.buffered.indexOf("\n");
        if (!line) continue;
        try {
          launcherVault.dispatchMessage(JSON.parse(line) as Record<string, unknown>);
        } catch {
          console.warn("[launcher] ignored a malformed message");
        }
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const attempt = launcherVault.reconnectAttempt;
      if (attempt <= 5 || attempt % 60 === 0) {
        console.warn(`[launcher] channel error: ${error.message}`);
        getMainLogger()?.process("launcher.channel-error", { code: error.code ?? null, message: error.message, attempt });
      }
      noteChannel(error.code ? `${error.code}: ${error.message}` : error.message);
      channelLost(socket);
    });
    socket.on("close", () => {
      if (launcherVault.channel === socket) noteChannel("closed");
      channelLost(socket);
    });
    socket.unref();
    if (pipe && !kept) socket.once("connect", connected);
    else connected();
  });
};

type Activation = NonNullable<ReleaseSlotsState["live"]>;
const currentSpawn = (live?: Activation): live is Activation => Boolean(live && live.instance === process.env.STELLA_LAUNCHER_INSTANCE &&
  live.spawnGen === spawnGen() && Number.isSafeInteger(live.id) && live.id > 0);

let arriving: { live: Activation; accepted: PromiseWithResolvers<void> } | undefined;
export const whenHostActive = () => arriving?.accepted.promise;
const adoptActivation = () => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR;
  if (!root || !liveSupervisor() || launcherVault.live || launcherVault.phase) return;
  try {
    const stored = JSON.parse(readFileSync(slotsFileOf(root), "utf8")) as ReleaseSlotsState;
    const slots = stored.pendingHost ?? stored;
    const live = slots.live;
    if (currentSpawn(live) && live.hostId === hostId() && live.commit === slots.active && live.path === slots.activePath) {
      launcherVault.live = live.id;
      if (hostId()) arriving = { live, accepted: Promise.withResolvers<void>() };
    }
  } catch {}
};

const presentActivation = async (live: Activation) => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR!;
  await updateReleaseSlots(root, (current) => {
    const next = current?.pendingHost ?? current;
    if (!next || !currentSpawn(next.live) || next.live.id !== live.id || next.live.hostId !== hostId() ||
        next.active !== live.commit || next.activePath !== live.path || next.live.commit !== live.commit || next.live.path !== live.path ||
        launcherVault.live !== live.id || launcherVault.exiting || launcherVault.startupError) {
      throw new Error("The host that painted no longer owns this change.");
    }
    return next;
  });
  arriving?.accepted.resolve();
  arriving = undefined;
  getMainLogger()?.process("app-source.applied", { mode: "retained-host", active: live.commit.slice(0, 12) });
  sendReadyIfStarted();
};

let onLegacyReady: (() => void) | null = null;
const sendReadyIfStarted = () => {
  if (arriving || launcherVault.interfaceStarting || launcherVault.readySent || !launcherVault.windowReady || launcherVault.exiting || launcherVault.startupError) return;
  if ((launcherVault.live || hostId()) && !launcherVault.runtimeStarted) return;
  launcherVault.readySent = true;
  notePhase("ready");
  onLegacyReady?.();
  onLegacyReady = null;
  return send({ op: "ready" });
};

// A #105 launcher watches the original start for its whole lifetime. Give an accepted in-place
// change its own full probation there too; the generation-aware supervisor owns this on newer installs.
const legacyProbation = (root: string, live: Activation) => {
  const timer = runAsKernel(() => nativeSetTimeout(() => {
    void updateReleaseSlots(root, async (current) => {
      if (!current || !currentSpawn(current.live) || current.live.id !== live.id || current.active !== live.commit ||
          current.activePath !== live.path || launcherVault.live !== live.id || !launcherVault.readySent ||
          !launcherVault.runtimeStarted || launcherVault.exiting || launcherVault.startupError) return current;
      const status = JSON.parse(await readFile(statusFile()!, "utf8"));
      if (status.pid !== process.pid || status.phase !== "ready" || status.spawnGen !== live.spawnGen || status.live !== live.id) return current;
      if (live.path === "app") {
        await git(path.join(root, "app"), ["update-ref", "--stdin"], {
          input: `verify HEAD ${live.commit}\nupdate refs/stella/known-good ${live.commit}\n`, timeoutMs: 5_000,
        });
      }
      return { ...current, knownGood: live.commit, knownGoodPath: live.path };
    }).catch((error) => console.warn("[launcher] could not confirm the live version", error));
  }, 60_000));
  timer.unref?.();
};

const activate = async (commit: string, replacing: boolean, stageHost = false): Promise<void> => {
  if (!isLauncherPresent() || process.env.STELLA_SUPERVISOR_SLOTS !== "1") return;
  const root = process.env.STELLA_LAUNCHER_DATA_DIR;
  const instance = process.env.STELLA_LAUNCHER_INSTANCE;
  const gen = spawnGen();
  if (!root || !instance || !gen || !statusFile() || (replacing && !liveSupervisor())) {
    throw new Error("The launcher cannot supervise this handoff.");
  }
  const slots = await updateReleaseSlots(root, (stored) => {
    const current = stageHost ? stored?.pendingHost : stored;
    if (!stored || !current || current.active !== commit || launcherVault.exiting || launcherVault.startupError || launcherVault.relaunching || retainingHost()) {
      throw new Error("Cannot confirm a version that isn't running.");
    }
    const last = currentSpawn(current.live) ? current.live.id : 0;
    if (last && last !== (launcherVault.pendingHost || launcherVault.live)) throw new Error("A newer host owns this start.");
    const id = Math.max(last, launcherVault.live, launcherVault.pendingHost) + 1;
    const next = { ...current, live: { instance, spawnGen: gen, id, hostId: hostId() + Number(replacing), commit, path: current.activePath } };
    return stageHost ? { ...stored, pendingHost: next } : next;
  });
  const live = (stageHost ? slots?.pendingHost : slots)?.live;
  if (!currentSpawn(live)) throw new Error("The launcher generation wasn't recorded.");
  if (replacing) {
    launcherVault.pendingHost = live.id;
    return;
  }
  launcherVault.pendingHost = 0;
  launcherVault.live = live.id;
  launcherVault.phase = launcherVault.windowReady ? "window-painted" : "host-connected";
  launcherVault.readySent = false;
  writeStatus();
  replayStartup();
  if (!liveSupervisor()) onLegacyReady = () => legacyProbation(root, live);
  sendReadyIfStarted();
};

/** After the active slot's interface and worker have accepted it, including taking a change back. */
export const reportLauncherLiveUpdate = (commit: string) => activate(commit, false);
/** The successor owns a fresh status path. This host keeps its old one until it has exited. */
export const prepareLauncherHostReplacement = (commit: string, stageHost: boolean) => activate(commit, true, stageHost);

export const connectLauncher = (options: { appDir?: string } = {}) => {
  if (options.appDir) launcherVault.appDir = options.appDir;
  if (!isLauncherPresent()) return;
  adoptActivation();
  launcherVault.interfaceBoot = (result) => {
    if (!result.ok) return reportLauncherStartupFailed(`Stella's interface didn't start: ${String(result.error)}`);
    if (!arriving) return sendReadyIfStarted();
    notePhase("window-painted");
    reportStartupPhase("window-painted");
    getMainLogger()?.process("startup.launcher-window-painted", { retained: true, elapsedMs: Math.round(process.uptime() * 1000) });
    void presentActivation(arriving.live).catch((error) => reportLauncherStartupFailed(`Could not confirm the new host: ${String(error)}`));
  };
  launcherVault.setHandler(handleMessage);
  notePhase("host-connected");
  if (!launcherVault.channel) openChannel();
  watchTurns();

  watchStartupFaults();

  if (!launcherVault.windowReadyHookInstalled) {
    launcherVault.windowReadyHookInstalled = true;
    runAsKernel(() => {
      app.on("browser-window-created", (_event, window: BrowserWindow) => {
        if (launcherVault.readySent) return;
        let grace: NodeJS.Timeout | null = null;
        const onShown = () => {
          if (window.isVisible()) ready("visible");
        };
        const stopWaiting = () => {
          if (grace) clearTimeout(grace);
          grace = null;
          window.off("show", onShown);
          window.off("restore", onShown);
          if (launcherVault.paintedAwaitingPresentation.get(window.id) === onPresented) {
            launcherVault.paintedAwaitingPresentation.delete(window.id);
          }
        };
        const ready = (via: "visible" | "presented" | "painted-grace") => {
          stopWaiting();
          if (launcherVault.readySent || window.isDestroyed()) return;
          launcherVault.windowReady = true;
          launcherVault.paintedAwaitingPresentation.clear();
          const written = sendReadyIfStarted();
          getMainLogger()?.process("startup.launcher-ready", {
            written,
            via,
            visible: window.isVisible(),
            minimized: window.isMinimized(),
            presented: launcherVault.presentedWindowId === window.id,
            elapsedMs: Math.round(process.uptime() * 1000),
          });
        };
        const onPresented = () => ready("presented");
        window.once("ready-to-show", () => {
          if (launcherVault.readySent) return;
          if (!hostId()) {
            notePhase("window-painted");
            reportStartupPhase("window-painted");
            getMainLogger()?.process("startup.launcher-window-painted", {
              visible: window.isVisible(),
              minimized: window.isMinimized(),
              presented: launcherVault.presentedWindowId === window.id,
              elapsedMs: Math.round(process.uptime() * 1000),
            });
          }
          queueMicrotask(() => {
            if (launcherVault.readySent || window.isDestroyed()) return;
            if (window.isVisible()) return ready("visible");
            if (launcherVault.presentedWindowId === window.id) return ready("presented");
            window.on("show", onShown);
            window.on("restore", onShown);
            launcherVault.paintedAwaitingPresentation.set(window.id, onPresented);
            grace = setTimeout(() => ready("painted-grace"), PAINTED_READY_GRACE_MS);
            grace.unref?.();
          });
        });
        window.once("closed", stopWaiting);
      });
    });
  }
};

/** How long the runtime gets to come up after main hit an uncaught error while starting, before the start is failed. */
const STARTUP_FAULT_GRACE_MS = 8_000;

/**
 * An uncaught error in main before the Stella runtime is up (a UI or host build that can't resolve a module, a
 * bootstrap step that throws outside its own error handling) leaves a painted window over a main that never finishes
 * starting. Main keeps running after uncaught errors, and the window already said ready, so without this the
 * supervisor would count the start as stable and promote it to known-good. If the runtime still isn't up a few
 * seconds after such an error, the start is reported failed (status file phase "failed"), well inside the
 * supervisor's stable window, and it recovers this start instead.
 */
const watchStartupFaults = () => {
  if (launcherVault.startupFaultWatchInstalled) return;
  launcherVault.startupFaultWatchInstalled = true;
  const fault = (kind: string, error: unknown) => {
    if (launcherVault.runtimeStarted || launcherVault.startupError || launcherVault.exiting) return;
    if (linuxStorageUnavailable(error) || isPeerDisconnectError(error) || thrownInUi(error)) return;
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    getMainLogger()?.process("startup.launcher-startup-fault", { kind, error: message.slice(0, 300), phase: launcherVault.phase });
    if (launcherVault.startupFaultTimer) return;
    launcherVault.startupFaultTimer = nativeSetTimeout(() => {
      launcherVault.startupFaultTimer = null;
      if (launcherVault.runtimeStarted || launcherVault.exiting) return;
      reportLauncherStartupFailed(`Stella's main process failed while starting (${kind}): ${message}`);
    }, STARTUP_FAULT_GRACE_MS);
  };
  runAsKernel(() => {
    process.on("uncaughtException", (error) => fault("uncaught exception", error));
    process.on("unhandledRejection", (reason) => fault("unhandled rejection", reason));
  });
};

/** The Stella runtime is up: a later uncaught error in main is logged and survived, as always, not a failed start. */
export const reportRuntimeStarted = () => {
  launcherVault.runtimeStarted = true;
  sendReadyIfStarted();
  if (launcherVault.startupFaultTimer) nativeClearTimeout(launcherVault.startupFaultTimer);
  launcherVault.startupFaultTimer = null;
};

export const reportWindowPresented = (window: BrowserWindow | null | undefined) => {
  if (!window || window.isDestroyed()) return;
  launcherVault.presentedWindowId = window.id;
  launcherVault.paintedAwaitingPresentation.get(window.id)?.();
};

export const holdForRelaunch = (hold: {
  image: string;
  mark: string;
  label: string;
  since: number;
  dark: boolean;
  frame: { x: number; y: number; width: number; height: number };
}) => {
  send({ op: "hold", ...hold });
};

export const reportPrepared = (prepared: { lockHash?: string; head?: string }) => {
  if (!prepared.lockHash && !prepared.head) return;
  send({ op: "prepared", ...prepared });
};

export const reportFailed = (reason: string) => {
  send({ op: "failed", reason: reason.slice(0, 4_000) });
};

/**
 * Startup failed for good after the window may already have painted (the runtime never came up): the status file says
 * phase "failed" with the error, and the channel gets startup-failed, so the supervisor recovers this spawn instead of
 * keeping a painted window whose runtime is dead (it never kills a painted window for silence alone).
 */
export const reportLauncherStartupFailed = (error: string) => {
  if (!isLauncherPresent()) return;
  const detail = error.slice(0, 4_000) || "startup failed";
  if (launcherVault.startupError === detail) return;
  launcherVault.startupError = detail;
  writeStatus();
  send({ op: "startup-failed", error: detail });
  getMainLogger()?.process("startup.launcher-startup-failed", { error: detail.slice(0, 300), phase: launcherVault.phase });
};

const sendNow = (message: Record<string, unknown>): Promise<void> => {
  if (message.op === "exiting") launcherVault.exiting = true;
  connectLauncher();
  const socket = launcherVault.channel;
  if (!socket || socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    socket.write(`${JSON.stringify({ ...message, ...generation() })}\n`, () => {
      clearTimeout(timer);
      resolve();
    });
  });
};

export const reportStartupFailure = (reason: string): Promise<void> =>
  sendNow({ op: "failed", reason: reason.slice(0, 4_000) });

export const quitAsSecondInstance = async () => {
  const holder = (app as { singleInstanceHolder?: "answered" | "silent" | null }).singleInstanceHolder;
  if (holder === "silent") {
    console.error("[startup] another Stella holds the single-instance lock and doesn't answer");
    if (process.env.STELLA_LAUNCHER_PROFILE_IN_USE === "1") {
      await sendNow({
        op: "profile-in-use",
        reason: t("desktop.startup.profileInUse"),
      });
      app.exit(1);
      return;
    }
    await sendNow({ op: "exiting", code: 0, expected: true });
    app.exit(0);
    return;
  }
  console.log("[startup] Stella is already running; handed this launch to it");
  await sendNow({ op: "exiting", code: 0, expected: true });
  app.quit();
};

const requestSignature = (op: "sign" | "sign-commit", commit: string): Promise<void> => {
  const id = nextSignId++;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingSigns.delete(id);
      reject(new Error("The launcher did not answer the signing request."));
    }, SIGN_TIMEOUT_MS);
    timer.unref?.();
    pendingSigns.set(id, { resolve, reject, timer });
    if (!send({ op, id, commit })) {
      clearTimeout(timer);
      pendingSigns.delete(id);
      reject(new Error("The launcher channel is closed."));
    }
  });
};

export const signHead = async (cwd: string): Promise<void> => {
  if (!isLauncherPresent()) return;
  await requestSignature("sign", await git(cwd, ["rev-parse", "HEAD"]));
};

export const signCommit = async (_cwd: string, commit: string): Promise<void> => {
  if (!isLauncherPresent() || process.env.STELLA_LAUNCHER_SIGN_COMMIT !== "1") return;
  await requestSignature("sign-commit", commit);
};

let cachedSigningKey: { encoded: string; key: ReturnType<typeof createPublicKey> } | null = null;

const TREE_RECORD_FILE = "tree-signing-hybrid";
const TREE_ALG = "p256+mldsa44";
const TREE_PUBLIC_KEY_BYTES = 65 + 1312;

const readTreeRecord = async (cwd: string, unsigned: Error): Promise<Buffer | null> => {
  const dir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  let text: string;
  try {
    text = await readFile(path.join(dir, TREE_RECORD_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw unsigned;
  }
  const [alg, encoded] = text.split("\n");
  const key = Buffer.from(encoded ?? "", "base64");
  if (alg !== TREE_ALG || key.length !== TREE_PUBLIC_KEY_BYTES) throw unsigned;
  return key;
};

export const assertHeadSigned = async (cwd: string): Promise<void> => {
  if (!isLauncherPresent()) return;
  const encodedKey = process.env.STELLA_LAUNCHER_PUBKEY?.trim();
  if (!encodedKey) {
    throw new Error("The launcher did not provide its signing key.");
  }
  const unsigned = new Error(
    "This version of Stella was changed outside of Stella's updates, so Stella won't build on it.",
  );
  const recordedKey = await readTreeRecord(cwd, unsigned);
  const treeKey = recordedKey ?? (process.env.STELLA_LAUNCHER_TREE_KEY?.trim() ? Buffer.from(process.env.STELLA_LAUNCHER_TREE_KEY.trim(), "base64") : null);
  const [tree, note, hybridNote] = await Promise.all([
    git(cwd, ["rev-parse", "HEAD^{tree}"]),
    gitRaw(cwd, ["notes", "--ref", SIGNED_NOTES_REF, "show", "HEAD"]),
    treeKey ? gitRaw(cwd, ["notes", "--ref", HYBRID_NOTES_REF, "show", "HEAD"]) : null,
  ]);
  const message = Buffer.from(`stella-tree-v1\n${tree}\n`);
  if (
    treeKey &&
    hybridNote?.code === 0 &&
    hybridVerify(TREE_ALG, treeKey, HYBRID_TREE_LABEL, message, Buffer.from(hybridNote.stdout.trim(), "base64"))
  ) {
    return;
  }
  if (recordedKey || note.code !== 0) throw unsigned;
  let key: ReturnType<typeof createPublicKey>;
  if (cachedSigningKey && cachedSigningKey.encoded === encodedKey) {
    key = cachedSigningKey.key;
  } else {
    key = createPublicKey({
      key: Buffer.from(encodedKey, "base64"),
      format: "der",
      type: "spki",
    });
    cachedSigningKey = { encoded: encodedKey, key };
  }
  const valid = verifySignature(
    "sha256",
    message,
    key,
    Buffer.from(note.stdout.trim(), "base64"),
  );
  if (!valid) throw unsigned;
};

/** `quiet`: the restart is unattended and its window comes back that way, never in front (see noteRelaunchWindow). */
export const relaunchApp = (options: { quiet?: string | null } = {}) => {
  launcherVault.relaunching = true;
  launcherVault.relaunchQuiet = options.quiet ?? null;
  if (isLauncherPresent() || retainingHost()) {
    launcherVault.relaunchRequested = true;
    app.quit();
    return;
  }
  app.relaunch();
  app.quit();
};

export const restartApp = () => {
  const devRestartRequestFile = process.env.STELLA_DEV_RESTART_REQUEST_FILE;
  if (process.env.NODE_ENV === "development" && devRestartRequestFile) {
    try {
      writeFileSync(devRestartRequestFile, String(Date.now()), "utf8");
    } catch (error) {
      console.error("Failed to request dev relaunch:", error);
    }
    app.quit();
    return;
  }
  relaunchApp();
};

export const isRelaunching = () => launcherVault.relaunching;

export const launcherExitCode = () => {
  launcherVault.exiting = true;
  const code = launcherVault.relaunchRequested && (isLauncherPresent() || retainingHost()) ? LAUNCHER_RELAUNCH_EXIT_CODE : 0;
  if (code !== LAUNCHER_RELAUNCH_EXIT_CODE || !retainingHost()) send({ op: "exiting", code, ...(code !== 0 && launcherVault.relaunchQuiet ? { quiet: launcherVault.relaunchQuiet } : {}) });
  return code;
};
