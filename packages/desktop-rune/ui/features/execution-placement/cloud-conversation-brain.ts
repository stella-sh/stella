import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import {
  piBrainPath,
  piBrainPreferredDevice,
  piBrainReturnsTo,
  type PiBrainClear,
  type PiBrainHost,
  type PiBrainRecord,
  type PiBrainResponse,
} from "@stella/contracts/turn-plane/pi-brain";
import {
  CONVERSATION_GONE_RECHECK_MS,
  ConversationGoneError,
  conversationGoneStatus,
  isConversationGone,
} from "@stella/contracts/conversation-gone";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { backendClient } from "@/platform/backend/backend-client";
import { useExecutionDeviceList } from "@/features/cloud/use-execution-device-list";
import { onConversationBrainChanged } from "./conversation-brain-signal";
import {
  executionTargetStore,
  type DesktopExecutionTarget,
} from "./execution-target-store";

// Where a conversation runs, read and changed through the cloud, for apps without Stella's desktop
// runtime (the phone and the web). It is the same record the desktop picker moves, so every device
// shows one choice. The execution target store is what this app's sends use and what its picker
// shows, so it always holds the open chat's place: its home computer when the cloud would bring it
// back there, else its own place, Automatic when it has none.

const REFRESH_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

const brainRequest = async (
  httpOrigin: string,
  conversationId: string,
  init?: RequestInit,
): Promise<PiBrainRecord | null> => {
  const token = await getAuthToken({});
  if (!token) throw new Error("Sign in to Stella to choose where Stella runs.");
  const response = await fetch(`${httpOrigin.replace(/\/+$/u, "")}${piBrainPath(conversationId)}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as (PiBrainResponse & { error?: string }) | null;
  const gone = conversationGoneStatus(response.status);
  if (gone) throw new ConversationGoneError(body?.error ?? "This conversation isn't there for this account.", gone);
  if (!response.ok || !body) {
    throw new Error(body?.error ?? `Where Stella runs could not be read (${response.status}).`);
  }
  return body.record;
};

export const brainRecordTarget = (record: PiBrainRecord | null | undefined): DesktopExecutionTarget =>
  !record
    ? { mode: "automatic" }
    : record.host === "cloud"
      ? { mode: "cloud" }
      : { mode: "device", deviceId: record.deviceId };

/** Where the chat's next turn runs: its home computer when the cloud would bring it back there (the same rule
 * the cloud applies to every send, and the desktop's picker shows), else its own place. A chat with no place yet,
 * or in the cloud only because its computer was away, keeps targeting the computer the user picked, online or
 * not, so the send goes to their most recent online pick before the cloud, and only a pick of Cloud means Cloud. */
export const effectiveBrainTarget = (
  record: PiBrainRecord | null,
  devices: readonly DeviceDestination[] | undefined,
): DesktopExecutionTarget => {
  const home = devices ? piBrainReturnsTo(record, devices) : undefined;
  if (home) return { mode: "device", deviceId: home.deviceId };
  if (!record || (record.host === "cloud" && record.failedOver)) {
    const picked = devices ? piBrainPreferredDevice(record, devices)?.deviceId : record?.failedOver?.deviceId;
    if (picked) return { mode: "device", deviceId: picked };
  }
  return brainRecordTarget(record);
};

/** The last place read for each chat this session, so reopening a chat targets it before the cloud answers. */
const knownPlaces = new Map<string, DesktopExecutionTarget>();

/** When the cloud last said a chat isn't there for this account: the timer and focus leave it alone for a while. */
const goneAt = new Map<string, number>();

/**
 * Keeps `executionTargetStore` on the open chat's place and moves it. `httpOrigin` is null where this app
 * doesn't place chats through the cloud (the desktop runtime does it there, or nobody is signed in): then the
 * hook leaves the store alone.
 */
export function useCloudConversationBrain(
  conversationId: string | null,
  httpOrigin: string | null,
): {
  moving: boolean;
  refresh: () => void;
  move: (target: DesktopExecutionTarget, label?: string) => Promise<void>;
} {
  const [moving, setMoving] = useState(false);
  // The chat the answers below are for (undefined until the first chat is seen) and a counter that a move
  // bumps, so a read sent before it can't put back the place it replaced.
  const current = useRef<string | null | undefined>(undefined);
  const generation = useRef(0);
  const httpOriginRef = useRef(httpOrigin);
  httpOriginRef.current = httpOrigin;

  // The open chat's record as last read, and the account's computers (which one is home), live.
  const record = useRef<{ conversationId: string; record: PiBrainRecord | null } | null>(null);
  const devices = useRef<DeviceDestination[] | undefined>(undefined);

  const apply = useCallback(() => {
    const id = current.current;
    const known = record.current;
    if (!id || known?.conversationId !== id) return;
    const target = effectiveBrainTarget(known.record, devices.current);
    knownPlaces.set(id, target);
    executionTargetStore.set(target);
  }, []);

  const settle = useCallback(
    (id: string, next: PiBrainRecord | null) => {
      if (current.current !== id) return;
      record.current = { conversationId: id, record: next };
      apply();
    },
    [apply],
  );

  useExecutionDeviceList({
    httpOrigin,
    onDevices: (listed) => {
      devices.current = listed;
      apply();
    },
  });

  const post = useCallback(
    async (id: string, body: PiBrainHost | PiBrainClear): Promise<void> => {
      const origin = httpOriginRef.current;
      if (!origin) return;
      generation.current += 1;
      setMoving(true);
      try {
        const moved = await brainRequest(origin, id, { method: "POST", body: JSON.stringify(body) });
        // The pick is also the account's home computer (none for the cloud or Automatic), which the cloud
        // brings chats back to, so the chat shows its new place only once home agrees.
        const home = moved?.host === "device" ? moved.deviceId : null;
        const homed = await backendClient
          .call("devices.setBrainHome", { deviceId: home })
          .then(() => true, () => false);
        if (homed && devices.current) {
          devices.current = devices.current.map(({ brainHome: _, ...device }) =>
            device.deviceId === home ? { ...device, brainHome: true as const } : device,
          );
        }
        settle(id, moved);
      } finally {
        setMoving(false);
      }
    },
    [settle],
  );

  const read = useCallback((force = true) => {
    const origin = httpOriginRef.current;
    const id = current.current;
    if (!origin || !id) return;
    const gone = goneAt.get(id);
    if (!force && gone !== undefined && Date.now() - gone < CONVERSATION_GONE_RECHECK_MS) return;
    const started = generation.current;
    void brainRequest(origin, id)
      .then((record) => {
        goneAt.delete(id);
        if (generation.current !== started || current.current !== id) return;
        settle(id, record);
      })
      .catch((error: unknown) => {
        if (isConversationGone(error)) goneAt.set(id, Date.now());
      });
  }, [settle]);

  // Switch the store to the chat that is open now, before anything can be sent in it.
  useLayoutEffect(() => {
    if (!httpOrigin) return;
    if (current.current === conversationId) return;
    current.current = conversationId;
    record.current = null;
    generation.current += 1;
    // Until the cloud answers, a chat targets where it was last seen, else where a chat with no place runs.
    executionTargetStore.set(
      (conversationId ? knownPlaces.get(conversationId) : undefined) ?? effectiveBrainTarget(null, devices.current),
    );
  }, [conversationId, httpOrigin]);

  useEffect(() => {
    if (!conversationId || !httpOrigin) return;
    read(false);
    const refresh = () => {
      if (document.visibilityState === "visible") read(false);
    };
    const stopSignal = onConversationBrainChanged((changed) => {
      if (changed === conversationId) read();
    });
    const timer = window.setInterval(refresh, REFRESH_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      stopSignal();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [conversationId, httpOrigin, read]);

  const move = useCallback(
    async (target: DesktopExecutionTarget, label?: string): Promise<void> => {
      const id = current.current;
      if (!httpOriginRef.current) return;
      if (!id) {
        // No chat open: the pick only sets what this app's sends use.
        executionTargetStore.set(target);
        return;
      }
      await post(
        id,
        target.mode === "automatic"
          ? { clear: true }
          : target.mode === "cloud"
            ? { host: "cloud" }
            : { host: "device", deviceId: target.deviceId, ...(label?.trim() ? { label: label.trim() } : {}) },
      );
    },
    [post],
  );

  const refresh = useCallback(() => read(), [read]);
  return { moving, refresh, move };
}
