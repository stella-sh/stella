import { nativeClearTimeout, nativeSetTimeout } from "../kernel/native-timers";

type IdleDeadline = { readonly didTimeout: boolean; timeRemaining(): number };
type IdleEntry = { cb: (deadline: IdleDeadline) => void; timeoutAt: number };

const FRAME_MS = 1000 / 60;
const LONG_IDLE_MS = 100;
const MAX_DEADLINE_MS = 50;

let lastActivity = 0;

/** Input, a commit or other frame work just happened: idle callbacks wait until a frame passes without any. */
export function noteUiActivity() {
  lastActivity = performance.now();
}

export function installIdleCallbacks(g: Record<string, any>) {
  let nextHandle = 1;
  const queue = new Map<number, IdleEntry>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerAt = Infinity;

  const arm = (at: number) => {
    if (timer && timerAt <= at) return;
    if (timer) nativeClearTimeout(timer);
    timerAt = at;
    timer = nativeSetTimeout(run, Math.max(0, at - performance.now()));
  };

  const nextWake = (now: number) => {
    let at = Math.max(now, lastActivity + FRAME_MS);
    for (const entry of queue.values()) if (entry.timeoutAt < at) at = entry.timeoutAt;
    return at;
  };

  const run = () => {
    timer = null;
    timerAt = Infinity;
    const start = performance.now();
    const quietFor = start - lastActivity;
    const idle = quietFor >= FRAME_MS;
    const end = start + (quietFor >= LONG_IDLE_MS ? MAX_DEADLINE_MS : FRAME_MS);
    const busy = () => lastActivity > start || performance.now() >= end;
    for (const [handle, entry] of [...queue]) {
      if (!queue.has(handle)) continue;
      const didTimeout = entry.timeoutAt <= performance.now();
      if (!didTimeout && (!idle || busy())) continue;
      queue.delete(handle);
      const deadline: IdleDeadline = {
        didTimeout,
        timeRemaining: () => (didTimeout || lastActivity > start ? 0 : Math.max(0, end - performance.now())),
      };
      try {
        entry.cb(deadline);
      } catch (error) {
        console.error("[dom] idle callback failed:", error);
      }
    }
    if (queue.size > 0) arm(nextWake(performance.now()));
  };

  g.requestIdleCallback = (cb: (deadline: IdleDeadline) => void, opts?: { timeout?: number }) => {
    const handle = nextHandle++;
    const now = performance.now();
    const timeout = Number(opts?.timeout);
    queue.set(handle, { cb, timeoutAt: timeout > 0 ? now + timeout : Infinity });
    arm(nextWake(now));
    return handle;
  };
  g.cancelIdleCallback = (handle: number) => {
    queue.delete(handle);
    if (queue.size === 0 && timer) {
      nativeClearTimeout(timer);
      timer = null;
      timerAt = Infinity;
    }
  };
}