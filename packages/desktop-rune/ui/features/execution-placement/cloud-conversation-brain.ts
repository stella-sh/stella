import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import {
  piBrainPath,
  piBrainPreferredDevice,
  piBrainReturnsTo,
  type PiBrainClear,
  type PiBrainHost,
  type PiBrainMover,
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
import { translateNow } from "@/shared/i18n";
import {
  executionTargetStore,
  type DesktopExecutionTarget,
} from "./execution-target-store";

const REFRESH_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

const brainRequest = async (
  httpOrigin: string,
  conversationId: string,
  init?: RequestInit,
): Promise<PiBrainRecord | null> => {
  const token = await getAuthToken({});
  if (!token) throw new Error(translateNow("app.chat.brainPlace.signInRequired"));
  const response = await fetch(`${httpOrigin.replace(/\/+$/u, "")}${piBrainPath(conversationId)}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as (PiBrainResponse & { error?: string }) | null;
  const gone = conversationGoneStatus(response.status);
  if (gone) throw new ConversationGoneError(body?.error ?? translateNow("app.chat.brainPlace.conversationGone"), gone);
  if (!response.ok || !body) {
    throw new Error(body?.error ?? translateNow("app.chat.brainPlace.readFailed", { status: response.status }));
  }
  return body.record;
};

export const brainRecordTarget = (record: PiBrainRecord | null | undefined): DesktopExecutionTarget =>
  !record
    ? { mode: "automatic" }
    : record.host === "cloud"
      ? { mode: "cloud" }
      : { mode: "device", deviceId: record.deviceId };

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

const knownPlaces = new Map<string, DesktopExecutionTarget>();

const goneAt = new Map<string, number>();

export function useCloudConversationBrain(
  conversationId: string | null,
  httpOrigin: string | null,
): {
  moving: boolean;
  refresh: () => void;
  move: (target: DesktopExecutionTarget, label?: string) => Promise<void>;
} {
  const [moving, setMoving] = useState(false);
  const current = useRef<string | null | undefined>(undefined);
  const generation = useRef(0);
  const httpOriginRef = useRef(httpOrigin);
  httpOriginRef.current = httpOrigin;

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
    async (id: string, body: (PiBrainHost & { by?: PiBrainMover }) | PiBrainClear): Promise<void> => {
      const origin = httpOriginRef.current;
      if (!origin) return;
      generation.current += 1;
      setMoving(true);
      try {
        const moved = await brainRequest(origin, id, { method: "POST", body: JSON.stringify(body) });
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

  useLayoutEffect(() => {
    if (!httpOrigin) return;
    if (current.current === conversationId) return;
    current.current = conversationId;
    record.current = null;
    generation.current += 1;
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
        executionTargetStore.set(target);
        return;
      }
      await post(
        id,
        target.mode === "automatic"
          ? { clear: true }
          : target.mode === "cloud"
            ? { host: "cloud", by: "user" }
            : { host: "device", deviceId: target.deviceId, ...(label?.trim() ? { label: label.trim() } : {}), by: "user" },
      );
    },
    [post],
  );

  const refresh = useCallback(() => read(), [read]);
  return { moving, refresh, move };
}
