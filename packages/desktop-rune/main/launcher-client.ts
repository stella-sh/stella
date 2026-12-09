import { app, type BrowserWindow } from "../host/platform/index.ts";
import { launcherVault } from "../host/kernel/platform-vault.ts";
import { runAsKernel } from "../host/kernel/host-scope.ts";
import { openFdSocket } from "../host/platform/fd-socket.ts";
import type { RestoreOutcome } from "./services/auth-service.js";
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { fstatSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { git, gitRaw } from "@stella/node-shared/app-source/git.js";
import { hybridVerify } from "@stella/contracts/pq-hybrid";
import { getMainLogger } from "./observability/main-logger.js";

export const LAUNCHER_RELAUNCH_EXIT_CODE = 75;
const SIGNED_NOTES_REF = "stella-signed";
const HYBRID_NOTES_REF = "stella-signed-hybrid";
const HYBRID_TREE_LABEL = "stella-launcher-tree";
const SIGN_TIMEOUT_MS = 30_000;
const PAINTED_READY_GRACE_MS = 10_000;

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

const launcherPipe = (): string | null => process.env.STELLA_LAUNCHER_PIPE?.trim() || null;

const detectLauncher = (): boolean => {
  if (process.env.STELLA_LAUNCHER !== "1") return false;
  if (launcherPipe() || process.platform === "win32") {
    return Boolean(launcherPipe());
  }
  try {
    return fstatSync(3).isSocket();
  } catch {
    return false;
  }
};

export const isLauncherPresent = (): boolean => (launcherVault.present ??= detectLauncher());

const send = (message: Record<string, unknown>): boolean => {
  const ch = launcherVault.channel;
  if (!ch || ch.destroyed) return false;
  ch.write(`${JSON.stringify(message)}\n`);
  return true;
};

const reportStartupPhase = (phase: "host-connected" | "window-painted") => {
  if (process.env.STELLA_LAUNCHER_STARTUP_INFO === "1") send({ op: "startup", phase });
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

export const connectLauncher = (options: { appDir?: string } = {}) => {
  if (options.appDir) launcherVault.appDir = options.appDir;
  if (!isLauncherPresent()) return;
  launcherVault.setHandler(handleMessage);
  if (!launcherVault.channel) {
    runAsKernel(() => {
      const kept = (net.Socket as KeepingSocket).kept?.(LAUNCHER_CHANNEL) ?? null;
      const socket =
        kept ??
        (launcherPipe()
          ? net.connect(launcherPipe()!)
          : openFdSocket(3));
      if (!kept) (socket as net.Socket & { keep?: (name: string) => boolean }).keep?.(LAUNCHER_CHANNEL);
      launcherVault.channel = socket;
      socket.setEncoding("utf8");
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
      socket.on("error", (error) => {
        console.warn(`[launcher] channel error: ${error.message}`);
      });
      socket.on("close", () => {
        launcherVault.channel = null;
        launcherVault.dispatchMessage({ op: "__channel-closed" });
      });
      socket.unref();
      reportStartupPhase("host-connected");
    });
  }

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
          launcherVault.readySent = true;
          launcherVault.paintedAwaitingPresentation.clear();
          const written = send({ op: "ready" });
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
          reportStartupPhase("window-painted");
          getMainLogger()?.process("startup.launcher-window-painted", {
            visible: window.isVisible(),
            minimized: window.isMinimized(),
            presented: launcherVault.presentedWindowId === window.id,
            elapsedMs: Math.round(process.uptime() * 1000),
          });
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

const sendNow = (message: Record<string, unknown>): Promise<void> => {
  connectLauncher();
  const socket = launcherVault.channel;
  if (!socket || socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    socket.write(`${JSON.stringify(message)}\n`, () => {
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
        reason: "Another copy of Stella is still running on this computer and isn't responding. Restarting the computer ends it.",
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

export const relaunchApp = () => {
  launcherVault.relaunching = true;
  if (isLauncherPresent()) {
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
  const code = launcherVault.relaunchRequested && isLauncherPresent() ? LAUNCHER_RELAUNCH_EXIT_CODE : 0;
  send({ op: "exiting", code });
  return code;
};
