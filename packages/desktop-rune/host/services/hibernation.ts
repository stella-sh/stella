import { engineWokeFromHibernation } from "@stella/node-shared/shared/engine-native";
import { checkActiveCanTeardown } from "../kernel/host-swapper";
import {
  collectHibernateCarry,
  hibernateAborted,
  hibernateBlockers,
  hibernateWakeAt,
  restoreHibernateCarry,
} from "@stella/node-shared/shared/hibernate-holds";

type Live = { live?(): number; carryAll?(): number; closeCarried?(): void };
type HibernateNatives = {
  rune: {
    hibernate?(wakeAtMs: number | null, carry: string | null, quietMs: number): boolean;
    carried?(): string | null;
    woke?(): boolean;
    unattended?(): boolean;
    quietMs?(): number;
    engineHolds?(): string | null;
    releaseCustody?(): number;
  };
  net: Live;
  http: Live;
  ws: Live & { adopt?(handle: number): boolean; keepalive?(handle: number, intervalMs: number, text: string): void };
  fetch: Live;
  proc: Live;
  custody?: { abort?(): void };
};

const natives = (): HibernateNatives | null => {
  const n = (globalThis as { __stellaNative?: HibernateNatives }).__stellaNative;
  return n?.rune?.hibernate ? n : null;
};

const enabled = (): boolean => process.env.STELLA_HOST_HIBERNATE === "1" && natives() !== null;

const AFTER_MS = (() => {
  const v = Number(process.env.STELLA_HOST_HIBERNATE_AFTER_MS);
  return Number.isFinite(v) && v > 0 ? v : 180_000;
})();
const CHECK_MS = Math.min(15_000, Math.max(1_000, Math.floor(AFTER_MS / 4)));
const UNADOPTED_GRACE_MS = 5_000;


/** Before any service starts: what the hibernated generation carried goes back to its holds. */
export const restoreHibernation = (): void => {
  const n = natives();
  const carried = n?.rune.carried?.();
  if (!carried) return;
  try {
    restoreHibernateCarry(JSON.parse(carried) as Record<string, unknown>);
  } catch (error) {
    console.error("[hibernate] the carried state could not be read:", error);
  }
};

/** Native work in flight that a disposed VM could not finish. */
const nativeBusy = (n: HibernateNatives): string | null => {
  const counts: Array<[string, number]> = [
    ["fetch", n.fetch.live?.() ?? 0],
    ["sockets", n.net.live?.() ?? 0],
    ["http-requests", n.http.live?.() ?? 0],
    ["children", n.proc.live?.() ?? 0],
  ];
  const busy = counts.filter(([, c]) => c > 0).map(([k, c]) => `${k}=${c}`);
  return busy.length ? busy.join(",") : null;
};

let lastBlocked = "";
let busySince = 0;

const carriedSocketHandles = (carry: Record<string, unknown>): number[] =>
  Object.values(carry).flatMap((value) => {
    const sockets = (value as { sockets?: Array<{ handle?: unknown }> } | null)?.sockets;
    return Array.isArray(sockets) ? sockets.flatMap((s) => (typeof s?.handle === "number" ? [s.handle] : [])) : [];
  });

const attempt = async (n: HibernateNatives): Promise<boolean> => {
  const guard = await checkActiveCanTeardown().catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
  const quiet = n.rune.quietMs?.() ?? 0;
  const checks: Array<() => string | null> = [
    () => (guard.ok ? null : guard.reason),
    () => (quiet < AFTER_MS ? `quiet ${Math.round(quiet / 1000)} s` : null),
    () => (n.rune.unattended?.() === false ? "window attended" : null),
    () => nativeBusy(n),
    () => n.rune.engineHolds?.() ?? null,
    () => hibernateBlockers().join(" ") || null,
  ];
  let why: string | null = null;
  for (const check of checks) if ((why = check())) break;
  if (why) {
    const busy = why.startsWith("quiet");
    if (!busy) busySince = 0;
    else busySince ||= Date.now();
    const said = !busy ? why : Date.now() - busySince > 2 * AFTER_MS ? `busy: the engine kept sending the host events (never quiet for ${Math.round(AFTER_MS / 1000)} s)` : lastBlocked;
    if (said !== lastBlocked) console.error(`[hibernate] held: ${said}`);
    lastBlocked = said;
    return false;
  }
  busySince = 0;
  const carry = collectHibernateCarry();
  const openSockets = n.ws.live?.() ?? 0;
  const servers = openSockets > 0 ? 0 : (n.net.carryAll?.() ?? 0) + (n.http.carryAll?.() ?? 0);
  const late = openSockets > 0 ? `websockets=${openSockets}` : nativeBusy(n);
  if (late) {
    for (const handle of carriedSocketHandles(carry)) {
      n.ws.adopt?.(handle);
      n.ws.keepalive?.(handle, 0, "");
    }
    n.custody?.abort?.();
    hibernateAborted();
    console.error(`[hibernate] held: ${late}`);
    lastBlocked = late;
    return false;
  }
  const wakeAt = hibernateWakeAt();
  console.error(`[hibernate] hibernating the host VM (carried servers ${servers}, wake ${wakeAt === null ? "on demand" : `in ${Math.round((wakeAt - Date.now()) / 1000)} s`})`);
  if (n.rune.hibernate?.(wakeAt, JSON.stringify(carry), AFTER_MS) === true) return true;
  hibernateAborted();
  return false;
};

/**
 * After services booted: a woken generation drops, after a grace, the carried handles it did not adopt; then, with
 * STELLA_HOST_HIBERNATE=1, the host checks every few seconds whether it may hibernate.
 */
export const startHibernation = (): void => {
  const n = natives();
  if (!n) return;
  if (engineWokeFromHibernation()) {
    const held = n.rune.releaseCustody?.() ?? 0;
    console.error(`[hibernate] woke: ${held} events still held for handles not adopted yet`);
    setTimeout(() => {
      n.net.closeCarried?.();
      n.http.closeCarried?.();
      n.ws.closeCarried?.();
    }, UNADOPTED_GRACE_MS);
  }
  if (!enabled()) return;
  let trying = false;
  const timer = setInterval(() => {
    if (trying) return;
    trying = true;
    void attempt(n)
      .then((done) => {
        if (done) clearInterval(timer);
      })
      .finally(() => {
        trying = false;
      });
  }, CHECK_MS);
};