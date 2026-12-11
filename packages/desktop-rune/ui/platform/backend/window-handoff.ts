import { APP_RELAUNCHING_EVENT } from "@stella/contracts/desktop/app-source";

const SESSION_PREFIX = "stella:handoff:";
const HANDOFF_KEY = "stella:window-handoff";
const HANDOFF_TTL_MS = 30_000;

const remembered = new Map<string, unknown>();
let handedOver: Record<string, unknown> | null | undefined;

const readHandedOver = (): Record<string, unknown> | null => {
  if (handedOver !== undefined) return handedOver;
  handedOver = null;
  try {
    const raw = window.localStorage.getItem(HANDOFF_KEY);
    if (raw) {
      const handoff = JSON.parse(raw) as { at: number; values: Record<string, unknown> };
      const age = Date.now() - handoff.at;
      if (age >= 0 && age < HANDOFF_TTL_MS) handedOver = handoff.values;
    }
  } catch {}
  return handedOver;
};

export const recallHandoff = <T>(key: string): T | undefined => {
  try {
    const raw = window.sessionStorage.getItem(`${SESSION_PREFIX}${key}`);
    if (raw) return JSON.parse(raw) as T;
  } catch {}
  return readHandedOver()?.[key] as T | undefined;
};

/** Drops everything remembered for the next window, so a data reset doesn't carry the old account's state across its reload. */
export const forgetHandoffs = (): void => {
  remembered.clear();
  handedOver = null;
  try {
    window.localStorage.removeItem(HANDOFF_KEY);
    for (let index = window.sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = window.sessionStorage.key(index);
      if (key?.startsWith(SESSION_PREFIX)) window.sessionStorage.removeItem(key);
    }
  } catch {}
};

export const rememberForHandoff = (key: string, value: unknown): void => {
  remembered.set(key, value);
  try {
    window.sessionStorage.setItem(`${SESSION_PREFIX}${key}`, JSON.stringify(value));
  } catch {}
};

const handOver = () => {
  if (remembered.size === 0) return;
  try {
    window.localStorage.setItem(
      HANDOFF_KEY,
      JSON.stringify({ at: Date.now(), values: Object.fromEntries(remembered) }),
    );
  } catch {}
};

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", handOver);
  window.addEventListener(APP_RELAUNCHING_EVENT, handOver);
}
