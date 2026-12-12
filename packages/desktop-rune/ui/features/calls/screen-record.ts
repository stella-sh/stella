// Recording your own outgoing screen share: the helper saves the packets the share already sends (no second capture
// or encode) to Videos/Stella. Only while a native share is live and its helper says it can (`record` on `live`).
// Others in the call see a mark beside your name (`recording` on your participant), set here.

import { useSyncExternalStore } from "react";
import { backendClient } from "@/platform/backend/backend-client";
import { translateNow as t } from "@/shared/i18n/active-translator";
import { revealLabel } from "@/shared/lib/reveal-in-folder";
import type { ScreenRecordEvent, ScreenShareEvent } from "../../../host/calls/screen-publisher";
import { showToast } from "../../kit";
import { callDeviceId, calls } from "./call-controller";

type RecordApi = { record: (name: string) => void; stopRecord: () => void; onEvent: (listener: (event: ScreenShareEvent) => void) => () => void };
const host = (): RecordApi | undefined => (typeof stella === "undefined" ? undefined : (stella.host?.screenShare as unknown as RecordApi | undefined));

export type ScreenRecordState = {
  /** A native share is live and its helper can save it. */
  capable: boolean;
  phase: "idle" | "starting" | "recording" | "stopping";
  since: number | null;
};

let state: ScreenRecordState = { capable: false, phase: "idle", since: null };
const listeners = new Set<() => void>();
const set = (patch: Partial<ScreenRecordState>) => {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useScreenRecord = (): ScreenRecordState => useSyncExternalStore(subscribe, () => state);

const announce = (recording: boolean) => {
  const { conversationId, callId } = calls.get();
  if (!conversationId || !callId) return;
  void backendClient.call("social.callUpdate", { conversationId, callId, deviceId: callDeviceId, recording }).catch(() => undefined);
};

const fileName = (path: string) => path.split(/[\\/]/u).pop() ?? path;

const pad = (n: number) => String(n).padStart(2, "0");

export function startRecording(title: string) {
  const api = host();
  if (!api || !state.capable || state.phase !== "idle") return;
  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
  set({ phase: "starting" });
  api.record(`${title} ${stamp}`);
}

export function stopRecording() {
  if (state.phase !== "recording" && state.phase !== "starting") return;
  set({ phase: "stopping" });
  host()?.stopRecord();
}

function saved(event: ScreenRecordEvent) {
  const path = event.path;
  if (!path) return;
  const system = window.desktop?.system;
  showToast({
    title: event.reason === "disk_full" ? t("calls.record.savedDiskFull") : t("calls.record.saved"),
    description: fileName(path),
    variant: event.reason === "disk_full" ? "error" : "success",
    duration: 10_000,
    action: { label: t("contextMenu.open"), onClick: () => void system?.openPath?.(path) },
    secondaryAction: { label: revealLabel(), onClick: () => system?.showItemInFolder?.(path) },
  });
}

function onEvent(event: ScreenShareEvent) {
  if (event.t === "state") {
    if (event.state === "live") set({ capable: event.record === true });
    else set({ capable: false });
    return;
  }
  if (event.t !== "record") return;
  if (event.state === "recording") {
    set({ phase: "recording", since: Date.now() });
    announce(true);
    return;
  }
  const wasOn = state.phase !== "idle";
  set({ phase: "idle", since: null });
  if (wasOn) announce(false);
  if (event.state === "saved") return saved(event);
  showToast({ title: event.reason === "disk_full" ? t("calls.record.diskFull") : t("calls.record.failed"), variant: "error" });
}

/** Listens once, from CallRuntime: a recording's end can arrive after the share and its controls are gone. */
export function listenForRecordings(): () => void {
  return host()?.onEvent(onEvent) ?? (() => undefined);
}