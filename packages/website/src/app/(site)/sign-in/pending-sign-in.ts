import {
  APP_SIGN_IN_LAUNCH_PARAM,
  APP_SIGN_IN_LAUNCH_PATTERN,
  APP_SIGN_IN_REQUEST_ID_PATTERN,
} from "@stella/contracts/app-sign-in";
import { SIGN_IN_HANDOFF_DEFAULT_TTL_MS } from "@stella/contracts/auth-handoff";

// OAuth returns to the same tab, but a magic link can open another. Use one
// localStorage key per request so simultaneous tabs never rewrite each other's state.
const PREFIX = "stella:app-sign-in:pending:";
const MAX_PENDING = 3; // BrowserSignIn on desktop
const OLD_LAUNCH = "stella:app-sign-in:launch";
const OLD_CONTINUE = "stella:app-sign-in:continue";

type Pending = { launch: string; expiresAt: number; autoContinue: boolean };

const launchInAddress = () => {
  const value = new URLSearchParams(window.location.hash.slice(1)).get(APP_SIGN_IN_LAUNCH_PARAM)?.trim() ?? "";
  return APP_SIGN_IN_LAUNCH_PATTERN.test(value) ? value : null;
};

const read = (key: string): Pending | null => {
  try {
    const item = JSON.parse(localStorage.getItem(key) ?? "null") as Pending | null;
    const now = Date.now();
    if (
      item &&
      typeof item.launch === "string" && APP_SIGN_IN_LAUNCH_PATTERN.test(item.launch) &&
      typeof item.expiresAt === "number" &&
      item.expiresAt > now && item.expiresAt <= now + SIGN_IN_HANDOFF_DEFAULT_TTL_MS &&
      typeof item.autoContinue === "boolean"
    ) return item;
  } catch {}
  return null;
};

const legacyLaunch = (): { requestId: string; item: Pending } | null => {
  try {
    const old = JSON.parse(localStorage.getItem(OLD_LAUNCH) ?? "null") as {
      requestId?: unknown;
      launch?: unknown;
    } | null;
    if (
      typeof old?.requestId === "string" && APP_SIGN_IN_REQUEST_ID_PATTERN.test(old.requestId) &&
      typeof old.launch === "string" && APP_SIGN_IN_LAUNCH_PATTERN.test(old.launch)
    ) {
      return {
        requestId: old.requestId,
        item: {
          launch: old.launch,
          expiresAt: Date.now() + SIGN_IN_HANDOFF_DEFAULT_TTL_MS,
          autoContinue: localStorage.getItem(OLD_CONTINUE) === old.requestId,
        },
      };
    }
  } catch {}
  return null;
};

// The panel may render before the effect migrates an in-flight redirect.
const pendingFor = (requestId: string): Pending | null => {
  const item = read(PREFIX + requestId);
  if (item) return item;
  const old = legacyLaunch();
  return old?.requestId === requestId ? old.item : null;
};

const prune = () => {
  const pending: { key: string; expiresAt: number }[] = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(PREFIX)) continue;
    const item = read(key);
    if (item) pending.push({ key, expiresAt: item.expiresAt });
    else localStorage.removeItem(key);
  }
  pending.sort((a, b) => b.expiresAt - a.expiresAt || a.key.localeCompare(b.key));
  for (const { key } of pending.slice(MAX_PENDING)) localStorage.removeItem(key);
};

export const keepLaunch = (requestId: string) => {
  const launch = launchInAddress();
  try {
    const old = legacyLaunch();
    if (old && !read(PREFIX + old.requestId)) {
      localStorage.setItem(PREFIX + old.requestId, JSON.stringify(old.item));
    }
    localStorage.removeItem(OLD_LAUNCH);
    localStorage.removeItem(OLD_CONTINUE);
    if (launch) {
      const expiresAt = Date.now() + SIGN_IN_HANDOFF_DEFAULT_TTL_MS;
      localStorage.setItem(PREFIX + requestId, JSON.stringify({ launch, expiresAt, autoContinue: false }));
    }
    prune();
  } catch {}
  if (launch) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
};

export const readLaunch = (requestId: string): string | null =>
  launchInAddress() ?? pendingFor(requestId)?.launch ?? null;

export const autoContinues = (requestId: string): boolean =>
  pendingFor(requestId)?.autoContinue ?? false;

export const setAutoContinue = (requestId: string, autoContinue: boolean) => {
  try {
    const item = pendingFor(requestId);
    if (item) localStorage.setItem(PREFIX + requestId, JSON.stringify({ ...item, autoContinue }));
  } catch {}
};

export const forgetLaunch = (requestId: string) => {
  try {
    localStorage.removeItem(PREFIX + requestId);
  } catch {}
};