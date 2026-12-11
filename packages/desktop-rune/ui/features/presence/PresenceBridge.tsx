// Tells the account the user is here: once when Stella is opened, shown or focused on this device,
// and while they use it (keys, presses, edits, scrolling) at most every PRESENCE_ACTIVE_EVERY_MS.
// The backend keeps one "last active" time for the account (contracts/backend/presence.ts). Never
// on a timer, never signed out, never from a hidden window; fire-and-forget, so a backend without
// the call costs nothing visible. Input only compares a timestamp: nothing else runs per event.
import { useEffect, useMemo, useState } from "react";
import { PRESENCE_ACTIVE_EVERY_MS, PRESENCE_LABEL_MAX, type PresenceSurface } from "@stella/contracts/backend/presence";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { isMobileRuneHost, stellaHostKind } from "@/platform/capabilities";
import { getDeviceIdOrNull } from "@/platform/desktop/device";

/** Opening, showing or focusing Stella says so at once, but a window flicking between apps says it at most this often. */
const OPENED_FLOOR_MS = 15_000;
/** Element events that come from input yet aren't the user doing something in Stella. */
const PASSIVE_EVENTS = new Set(["hover", "layout", "size"]);

const surface: PresenceSurface = isMobileRuneHost() ? "phone" : stellaHostKind() === "desktop" ? "desktop" : "web";

let signedIn = false;
let label: string | null = null;
/** Something asked to say "active" before this device's label was known. */
let due = false;
let lastSentAt = 0;

const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

const send = (now: number) => {
  if (label === null) {
    due = true;
    return;
  }
  lastSentAt = now;
  void backendClient.call("presence.active", { surface, label }).catch(() => undefined);
};

/** Stella was opened, shown or focused here. */
const opened = () => {
  if (!signedIn || !visible()) return;
  const now = Date.now();
  if (now - lastSentAt < OPENED_FLOOR_MS) return;
  send(now);
};

/** The user did something in Stella. */
const used = () => {
  if (!signedIn) return;
  const now = Date.now();
  if (now - lastSentAt < PRESENCE_ACTIVE_EVERY_MS || !visible()) return;
  send(now);
};

let listening = false;
const listen = () => {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("focus", opened);
  document.addEventListener("visibilitychange", opened);
  if (surface === "desktop") {
    // The engine marks the element events a key, press, edit or wheel caused.
    globalThis.stella?.on?.("ev", (event) => {
      if (event.input && !PASSIVE_EVENTS.has(event.e)) used();
    });
  } else {
    for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) window.addEventListener(type, used, { capture: true, passive: true });
  }
};

const setSignedIn = (next: boolean) => {
  if (next === signedIn) return;
  signedIn = next;
  due = false;
  lastSentAt = 0;
  if (next) opened();
};

const setLabel = (next: string) => {
  label = next.trim().slice(0, PRESENCE_LABEL_MAX) || surface;
  if (!due) return;
  due = false;
  if (signedIn && visible()) send(Date.now());
};

/** The phone as its owner knows it, from what the web view says it runs on. */
const phoneLabel = (): string => {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const agent = nav?.userAgent ?? "";
  if (/iPad/u.test(agent) || (/Macintosh/u.test(agent) && (nav?.maxTouchPoints ?? 0) > 1)) return "iPad";
  if (/iPhone|iPod/u.test(agent)) return "iPhone";
  if (/Android/u.test(agent)) return "Android phone";
  return "phone";
};

/** This computer's name as Stella's device list shows it. */
function useComputerLabel(enabled: boolean): string | null {
  const [deviceId, setDeviceId] = useState<string | null | undefined>(undefined);
  const list = useBackendValue("devices.list", enabled ? {} : "skip");
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void getDeviceIdOrNull().then(
      (id) => live && setDeviceId(id),
      () => live && setDeviceId(null),
    );
    return () => {
      live = false;
    };
  }, [enabled]);
  return useMemo(() => {
    if (!enabled || deviceId === undefined) return null;
    if (deviceId === null) return "computer";
    if (!list) return null;
    const name = list.devices.find((device) => device.deviceId === deviceId)?.label?.trim().replace(/\.local$/iu, "");
    return name || "computer";
  }, [deviceId, enabled, list]);
}

/** Says "active" for this device while someone is signed in. Mount once, in the app's root. */
export function PresenceBridge() {
  const { hasConnectedAccount } = useAuthSessionState();
  const computerLabel = useComputerLabel(hasConnectedAccount && surface === "desktop");
  useEffect(() => {
    listen();
  }, []);
  useEffect(() => {
    if (surface === "desktop") {
      if (computerLabel !== null) setLabel(computerLabel);
    } else setLabel(surface === "phone" ? phoneLabel() : "web");
  }, [computerLabel]);
  useEffect(() => {
    setSignedIn(hasConnectedAccount);
  }, [hasConnectedAccount]);
  return null;
}