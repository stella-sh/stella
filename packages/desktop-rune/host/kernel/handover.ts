import { readFileSync } from "node:fs";
import path from "node:path";

export const HOST_HANDOVER_SCHEMA = 1;

export const REQUIRED_HOST_RUNTIME_EXPORTS = [
  "HANDOVER_SCHEMA",
  "canAdoptHandover",
  "getZodNamespace",
  "start",
  "teardown",
  "healthCheck",
  "checkCanTeardown",
  "commitHandover",
  "commitRollback",
  "finishHotSwappedApply",
  "handleControl",
] as const;

export function detectTargetHandoverSchema(repoRoot: string, entryFile: string): number {
  try {
    const runtimeSrc = readFileSync(entryFile, "utf8");
    const m = /export\s+const\s+HANDOVER_SCHEMA\s*=\s*(\d+)/.exec(runtimeSrc);
    if (m) return Number(m[1]);
  } catch {}
  const handoverFile = path.join(repoRoot, "packages", "desktop-rune", "host", "kernel", "handover.ts");
  try {
    const src = readFileSync(handoverFile, "utf8");
    const m = /export\s+const\s+HOST_HANDOVER_SCHEMA\s*=\s*(\d+)/.exec(src);
    if (m) return Number(m[1]);
  } catch {}
  return HOST_HANDOVER_SCHEMA;
}

export type BackendLiveWatchSnapshot = {
  contentsId: number;
  baseUrl: string;
  documentId: string;
  subscriptionId: string;
  view: string;
  args: unknown;
};

export type KernelRollbackSpec = {
  cwd: string;
  from: string;
  to: string;
  installedDeps: boolean;
  installArgs: string[];
};

export type ApplySettleSpec = {
  kind: "apply" | "revert";
  from: string;
  to: string;
  paths: string[];
  hasUiChanges: boolean;
  hasRuntimeChanges: boolean;
  hasDepChanges: boolean;
  receipt?: {
    draft?: string;
    draftTip?: string;
    change?: { named: string; summary: string; device: string; tip: string; base?: string };
  };
  wanted?: unknown;
  undo?: {
    sha: string;
    revert: string;
    seenArrived?: { at: number; sha: string; revert?: string } | null;
  };
  label?: string;
  applied?: unknown;
};

export type HostHandover = {
  schema: number;
  fromGeneration: number;
  capturedAt: number;
  windows: {
    mainWindowId: number | null;
    mainWindowVisible: boolean;
    mainWindowMode: string | null;
    overlayWindowId: number | null;
    companionWindowId: number | null;
    companionExpanded: boolean;
    companionVisible: boolean;
    viewerWindowIds: number[];
    viewerWindows?: Array<{
      windowId: number;
      key: string;
      url: string;
      title?: string;
    }>;
  };
  backendLive: {
    watches: BackendLiveWatchSnapshot[];
  };
  startupPainted: boolean;
  runtimeDetached: boolean;
  trayActive: boolean;
  appSource: {
    settle?: ApplySettleSpec | null;
    lastPublishedState?: unknown;
    pendingCommit?: boolean;
  };
  uiState?: {
    mode: "chat" | "voice";
    conversationId: string | null;
    isVoiceRtcActive: boolean;
  };
};

export type HandoverValidation =
  | { ok: true; handover: HostHandover }
  | { ok: false; reason: string };

export function validateHandover(value: unknown, expectedSchema: number): HandoverValidation {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "Handover snapshot is not an object." };
  }
  const h = value as Partial<HostHandover>;
  if (typeof h.schema !== "number" || h.schema !== expectedSchema) {
    return {
      ok: false,
      reason: `Handover schema mismatch (snapshot=${String(h.schema)}, expected=${expectedSchema}).`,
    };
  }
  if (typeof h.fromGeneration !== "number" || !Number.isFinite(h.fromGeneration)) {
    return { ok: false, reason: "Handover snapshot missing valid fromGeneration." };
  }
  if (!h.windows || typeof h.windows !== "object") {
    return { ok: false, reason: "Handover snapshot missing windows state." };
  }
  if (h.windows.mainWindowId !== null && typeof h.windows.mainWindowId !== "number") {
    return { ok: false, reason: "Handover snapshot has invalid mainWindowId." };
  }
  if (!Array.isArray(h.windows.viewerWindowIds)) {
    return { ok: false, reason: "Handover snapshot missing viewerWindowIds array." };
  }
  if (!h.backendLive || !Array.isArray(h.backendLive.watches)) {
    return { ok: false, reason: "Handover snapshot missing backendLive.watches array." };
  }
  if (typeof h.startupPainted !== "boolean" || typeof h.runtimeDetached !== "boolean") {
    return { ok: false, reason: "Handover snapshot missing startupPainted/runtimeDetached flags." };
  }
  if (!h.appSource || typeof h.appSource !== "object") {
    return { ok: false, reason: "Handover snapshot missing appSource state." };
  }
  return { ok: true, handover: h as HostHandover };
}

export type HostSwapOutcome =
  | {
      ok: true;
      generation: number;
      swapMs: number;
      buildMs: number;
      teardownMs: number;
      startMs: number;
      healthMs: number;
      uiSwapped: boolean;
    }
  | {
      ok: false;
      fallback: "restart" | "rolled-back" | "failed" | "deferred";
      reason: string;
    };

export type HostSwapStats = {
  generation: number;
  swaps: number;
  rollbacks: number;
  liveHostGenerations: number[];
  lastSwapMs: number | null;
  lastBuildMs: number | null;
  lastTeardownMs: number | null;
  lastStartMs: number | null;
  lastHealthMs: number | null;
  inFlightCalls: number;
  swapping: boolean;
  scopes: unknown[];
  bridgeListeners: Record<string, number>;
  shortcutCount: number;
  trayCount: number;
  localOwnerPort: number | null;
  localOwnerWatchers: number;
};
