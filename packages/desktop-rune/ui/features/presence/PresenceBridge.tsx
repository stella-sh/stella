import { useEffect, useMemo, useState } from "react";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { PRESENCE_ACTIVE_EVERY_MS, PRESENCE_LABEL_MAX, type PresenceSurface } from "@stella/contracts/backend/presence";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { backendClient, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { isMobileRuneHost, stellaHostKind } from "@/platform/capabilities";
import { getDeviceIdOrNull } from "@/platform/desktop/device";

const OPENED_FLOOR_MS = 15_000;
const PASSIVE_EVENTS = new Set(["hover", "layout", "size"]);

const surface: PresenceSurface = isMobileRuneHost() ? "phone" : stellaHostKind() === "desktop" ? "desktop" : "web";

let signedIn = false;
let label: string | null = null;
let installId: string | undefined;
let due = false;
let lastSentAt = 0;

const localInstallId = (): string | undefined => {
  try {
    const key = "stella:presence-install-id";
    const stored = window.localStorage.getItem(key);
    if (stored && stored.length <= 256) return stored;
    const id = crypto.randomUUID();
    window.localStorage.setItem(key, id);
    return window.localStorage.getItem(key) === id ? id : undefined;
  } catch {
    return undefined;
  }
};

const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

const send = (now: number) => {
  if (label === null) {
    due = true;
    return;
  }
  lastSentAt = now;
  const epoch = readBackendAccountEpoch();
  const args = { surface, label };
  void backendClient.call("presence.active", { ...args, installId }).catch((error) => {
    if (!signedIn || !installId || epoch !== readBackendAccountEpoch()) return;
    if (error instanceof BackendRequestError && error.code === "BAD_REQUEST") {
      void backendClient.call("presence.active", args).catch(() => undefined);
    }
  });
};

const opened = () => {
  if (!signedIn || !visible()) return;
  const now = Date.now();
  if (now - lastSentAt < OPENED_FLOOR_MS) return;
  send(now);
};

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

const setLabel = (next: string, id: string | undefined) => {
  installId = id;
  label = next.trim().slice(0, PRESENCE_LABEL_MAX) || surface;
  if (!due) return;
  due = false;
  if (signedIn && visible()) send(Date.now());
};

const phoneLabel = (): string => {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const agent = nav?.userAgent ?? "";
  if (/iPad/u.test(agent) || (/Macintosh/u.test(agent) && (nav?.maxTouchPoints ?? 0) > 1)) return "iPad";
  if (/iPhone|iPod/u.test(agent)) return "iPhone";
  if (/Android/u.test(agent)) return "Android phone";
  return "phone";
};

function useComputerLabel(enabled: boolean) {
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
    if (deviceId === null) return { label: "computer", deviceId: undefined };
    if (!list) return null;
    const name = list.devices.find((device) => device.deviceId === deviceId)?.label?.trim().replace(/\.local$/iu, "");
    return { label: name || "computer", deviceId };
  }, [deviceId, enabled, list]);
}

export function PresenceBridge() {
  const { hasConnectedAccount } = useAuthSessionState();
  const computerLabel = useComputerLabel(hasConnectedAccount && surface === "desktop");
  useEffect(() => {
    listen();
  }, []);
  useEffect(() => {
    if (surface === "desktop") {
      if (computerLabel !== null) setLabel(computerLabel.label, computerLabel.deviceId);
    } else if (hasConnectedAccount) setLabel(surface === "phone" ? phoneLabel() : "web", localInstallId());
  }, [computerLabel, hasConnectedAccount]);
  useEffect(() => {
    setSignedIn(hasConnectedAccount);
  }, [hasConnectedAccount]);
  return null;
}