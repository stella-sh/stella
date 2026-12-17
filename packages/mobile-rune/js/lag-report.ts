// The JS half of the app's lag recorder (ios/StellaRune/LagRecorder.swift), on in every build.
//
// The recorder watches frames from the main thread and cannot see this one, so every two seconds
// this thread says how it has been: how long it was busy and its longest single task (both timed
// natively around each call into JS, so the promise work a call leaves behind counts), the
// longest a task waited past its time for it (a stall, whatever the cause, timed natively so an
// idle thread isn't woken to check), what it sent the engine, and how much it holds (elements,
// timers). An episode's `js` block is made of these.
//
// It also carries the recorder's file off the phone once the signed-in account shares diagnostics:
// the recorder keeps one file per account (`Documents/lag/<owner>.jsonl`, diagnostics.ts), and when
// the signed-in account's has new lines it goes to that account's own Drive as
// `Diagnostics/Stella Rune/lag-log-<install>.jsonl`, at most every two minutes, including when the
// app leaves the screen. Numbers only; nothing from the chat.
import { stats } from "../../desktop-rune/host/bridge";
import { liveInstances } from "../../desktop-rune/host/reconciler";
import { diagnosticsOwner, diagnosticsSharing, installId, uploadFileToDrive } from "./diagnostics";

const REPORT_MS = 2_000;
const UPLOAD_CHECK_MS = 60_000;
const UPLOAD_GAP_MS = 120_000;
const UPLOADED_KEY = "stella.lag.uploadedRev";

export function installLagReport(): { leaving(): void; setVisible(v: boolean): void } {
  const N = __native;
  const g = globalThis as any;
  if (!N.lagJs || !N.lagRev || !N.lagBusy) return { leaving() {}, setVisible() {} };

  let visible = true;
  let last = { ...stats };
  let reportTimer: ReturnType<typeof setInterval> | null = null;
  let uploadTimer: ReturnType<typeof setInterval> | null = null;

  const reportTick = () => {
    const [busyMs, longestMs, longest, ws, stall = 0] = N.lagBusy!();
    // Two idle seconds (nothing ran here, nothing waited, nothing reached the engine) say nothing
    // an episode needs: the recorder hears nothing rather than a row of zeros.
    const idle = busyMs < 1 && stall < 1 && ws === 0 && stats.renders === last.renders && stats.ops === last.ops && stats.events === last.events;
    if (visible && !idle) {
      const [timers, repeating] = (g.__timerCounts?.() as [number, number] | undefined) ?? [0, 0];
      N.lagJs!(
        JSON.stringify({
          busyMs: Math.round(busyMs),
          longestMs: Math.round(longestMs),
          longest,
          stallMs: Math.round(stall),
          renders: stats.renders - last.renders,
          ops: stats.ops - last.ops,
          bytes: stats.bytes - last.bytes,
          events: stats.events - last.events,
          ws,
          nodes: liveInstances(),
          timers,
          repeating,
        }),
      );
    }
    last = { ...stats };
  };

  let uploading = false;
  const upload = async () => {
    const owner = diagnosticsOwner();
    if (!owner || !diagnosticsSharing.get(owner)) return;
    const path = `${N.env.documents}/lag/${owner}.jsonl`;
    const sentKey = `${UPLOADED_KEY}.${owner}`;
    const rev = N.lagRev!();
    if (uploading || rev === 0 || String(rev) === N.storageGet(sentKey) || (N.fileSize?.(path) ?? 1) <= 0) return;
    // Leaving often adds a moments line. Re-sending the whole file on every app switch
    // (or retrying a failed upload) must share the periodic check's budget, even on relaunch.
    // Only the success below marks a revision sent; a throttled one remains on disk.
    const attemptKey = `stella.lag.attemptAt.${owner}`;
    const now = Date.now();
    const elapsed = now - Number(N.storageGet(attemptKey));
    if (elapsed >= 0 && elapsed < UPLOAD_GAP_MS) return;
    N.storageSet(attemptKey, String(now));
    uploading = true;
    try {
      // Streamed from disk natively: the JS thread never reads the file (it read and encoded half a
      // megabyte here, a 70 ms stall, every time the log went up).
      const saved = await uploadFileToDrive(path, `Diagnostics/Stella Rune/lag-log-${installId()}.jsonl`, "application/x-ndjson", "stella-rune-lag-log", "Saving the lag log", owner, true);
      N.storageSet(sentKey, String(rev));
      console.info(`[lag] log saved to Drive at ${saved.path} (${saved.bytes} bytes, revision ${rev})`);
    } catch (e) {
      // Signed out, offline or a full Drive: the file stays on the phone and goes up next time.
      console.info(`[lag] log not saved to Drive: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      uploading = false;
    }
  };

  const syncTimers = () => {
    if (visible) {
      if (reportTimer === null) reportTimer = setInterval(reportTick, REPORT_MS);
    } else if (reportTimer !== null) {
      clearInterval(reportTimer);
      reportTimer = null;
    }
    const wantsUpload = visible && diagnosticsSharing.get(diagnosticsOwner());
    if (wantsUpload) {
      if (uploadTimer === null) uploadTimer = setInterval(() => void upload(), UPLOAD_CHECK_MS);
    } else if (uploadTimer !== null) {
      clearInterval(uploadTimer);
      uploadTimer = null;
    }
  };
  syncTimers();
  diagnosticsSharing.subscribe(syncTimers);

  return {
    /** The app is leaving the screen: save what is new if due. */
    leaving() {
      void upload();
    },
    setVisible(v: boolean) {
      if (visible === v) return;
      visible = v;
      if (v) {
        // Discard work counted while away so returning starts a clean window.
        N.lagBusy!();
        last = { ...stats };
      }
      // Tasks wait while the app is away; only a wait on screen is a stall.
      N.lagStallReset?.();
      syncTimers();
    },
  };
}
