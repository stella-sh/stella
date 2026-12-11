import { readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromiumFor, hasProfileProcess, runningChromium, type ChromiumProcess } from "./chromium";
import type { Session } from "./session";

const EPHEMERAL_PREFIX = "stella-rune-chromium-";
const EPHEMERAL_PROFILE = path.join(os.tmpdir(), `${EPHEMERAL_PREFIX}${process.pid}`);

type EphemeralContext = {
  proc: ChromiumProcess;
  browserContextId: string;
  onExit: () => void;
};
type ProfileRegistry = {
  contexts: Map<string, Promise<EphemeralContext>>;
  swept: boolean;
};

const PROFILES_KEY = Symbol.for("stella.rune.chromium.profiles");
const profileRegistry: ProfileRegistry = (() => {
  const g = globalThis as Record<symbol, ProfileRegistry | undefined>;
  let existing = g[PROFILES_KEY];
  if (!existing) {
    existing = { contexts: new Map(), swept: false };
    g[PROFILES_KEY] = existing;
  }
  return existing;
})();
const { contexts } = profileRegistry;

const sessionKey = (session: Session) => session.partition;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
const removeEphemeralProfile = () => { try { rmSync(EPHEMERAL_PROFILE, { recursive: true, force: true }); } catch {} };

/**
 * The in-memory sessions' Chromium profile lives in the temp folder, which on Linux is usually RAM. It goes when
 * its Chromium exits or the host exits normally; a host that is signalled or killed (a quit, an OOM kill, a crash)
 * leaves its folder behind, so every host, shortly after it starts, deletes this user's folders whose host is gone.
 */
const sweepDeadProfiles = () => {
  if (profileRegistry.swept) return;
  profileRegistry.swept = true;
  const uid = process.getuid?.();
  let names: string[];
  try { names = readdirSync(os.tmpdir()).filter((name) => name.startsWith(EPHEMERAL_PREFIX)); } catch { return; }
  for (const name of names) {
    const pid = Number(name.slice(EPHEMERAL_PREFIX.length));
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) continue;
    const dir = path.join(os.tmpdir(), name);
    try {
      if (uid !== undefined && statSync(dir).uid !== uid) continue;
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  process.once("exit", removeEphemeralProfile);
};
setTimeout(sweepDeadProfiles, 10_000).unref?.();

async function openContextOn(
  key: string,
  proc: ChromiumProcess,
  getOwnerPromise: () => Promise<EphemeralContext>,
): Promise<EphemeralContext> {
  proc.retainPage();
  try {
    const { browserContextId } = await proc.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: false });
    const entry: EphemeralContext = {
      proc,
      browserContextId,
      onExit: () => {
        if (contexts.get(key) === getOwnerPromise()) contexts.delete(key);
        if (proc.profileDir === EPHEMERAL_PROFILE && !hasProfileProcess(EPHEMERAL_PROFILE)) {
          removeEphemeralProfile();
        }
      },
    };
    proc.once("exit", entry.onExit);
    return entry;
  } finally {
    proc.releasePage();
  }
}

/** The Chromium profile a session's pages open in: its own on-disk profile, or an isolated in-memory browser context. */
export async function chromiumTargetFor(session: Session): Promise<{ profileDir: string; proc?: ChromiumProcess; browserContextId?: string }> {
  const persistent = session.chromiumProfileDir;
  if (persistent) return { profileDir: persistent };
  const key = sessionKey(session);
  for (let attempt = 0; attempt < 3; attempt++) {
    const existingPromise = contexts.get(key);
    if (existingPromise) {
      try {
        const existing = await existingPromise;
        if (existing.proc.isActive) {
          return { profileDir: existing.proc.profileDir, proc: existing.proc, browserContextId: existing.browserContextId };
        }
        if (contexts.get(key) === existingPromise) contexts.delete(key);
      } catch {
        if (contexts.get(key) === existingPromise) contexts.delete(key);
      }
      continue;
    }
    sweepDeadProfiles();
    const created: Promise<EphemeralContext> = (async () => {
      // Reuse an already-running Chromium process with an isolated off-the-record BrowserContext
      // (separate storage, cookies, cache and site-isolated renderers) to avoid spawning a second
      // ~250 MiB Chromium tree just for ephemeral sessions like page previews.
      const existingProc = runningChromium(EPHEMERAL_PROFILE);
      if (existingProc) {
        try {
          return await openContextOn(key, existingProc, () => created);
        } catch {}
      }
      const ephemeralProc = await chromiumFor(EPHEMERAL_PROFILE);
      return await openContextOn(key, ephemeralProc, () => created);
    })();
    created.catch(() => {
      if (contexts.get(key) === created) contexts.delete(key);
    });
    contexts.set(key, created);
    const resolved = await created;
    if (resolved.proc.isActive) {
      return { profileDir: resolved.proc.profileDir, proc: resolved.proc, browserContextId: resolved.browserContextId };
    }
    if (contexts.get(key) === created) contexts.delete(key);
  }
  throw new Error("Chromium exited before an ephemeral browser context could be created.");
}

/** Returns the currently registered incognito BrowserContext ID for an in-memory session, if any. */
export async function currentEphemeralContextId(session: Session): Promise<string | null> {
  const pending = contexts.get(sessionKey(session));
  if (!pending) return null;
  const resolved = await pending.catch(() => null);
  return resolved?.proc.isActive ? resolved.browserContextId : null;
}

/** Disposes an in-memory session's off-the-record BrowserContext so its caches and storage release immediately. */
export async function disposeEphemeralContext(session: Session, expectedContextId?: string): Promise<void> {
  const key = sessionKey(session);
  const pending = contexts.get(key);
  if (!pending) return;
  const resolved = await pending.catch(() => null);
  if (!resolved) {
    if (contexts.get(key) === pending) contexts.delete(key);
    return;
  }
  if (expectedContextId !== undefined && resolved.browserContextId !== expectedContextId) {
    return;
  }
  if (contexts.get(key) === pending) contexts.delete(key);
  resolved.proc.off("exit", resolved.onExit);
  if (resolved.proc.isActive) {
    await resolved.proc.send("Target.disposeBrowserContext", { browserContextId: resolved.browserContextId }).catch(() => {});
  } else if (resolved.proc.profileDir === EPHEMERAL_PROFILE && !hasProfileProcess(EPHEMERAL_PROFILE)) {
    removeEphemeralProfile();
  }
}
