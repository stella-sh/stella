export type EngineDisplay = {
  id: number;
  label?: string;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
  size?: { width: number; height: number };
  physical?: { x: number; y: number; width: number; height: number };
  primary?: boolean;
  scaleFactor: number;
  rotation?: number;
  internal?: boolean;
  colorDepth?: number;
  detected?: boolean;
};

export type EngineMenuItem = {
  id?: string;
  label?: string;
  accelerator?: string;
  enabled?: boolean;
  checked?: boolean;
  visible?: boolean;
  type?: "normal" | "separator" | "checkbox" | "radio" | "submenu";
  role?: string;
  submenu?: EngineMenuItem[];
};

export type EngineBounds = { x: number; y: number; width: number; height: number };

export type EngineApi = typeof import("../bridge").engine;

export type EngineEventOf = {
  window: { t: "window"; id: string; kind: string; bounds?: EngineBounds; w?: number; h?: number };
  notification: { t: "notification"; id: string; action: "click" | "close" };
  menu: { t: "menu"; id: string };
  tray: { t: "tray"; id: string; kind: "click" | "menu" | "double-click" | "right-click"; item?: string };
  shortcut: { t: "shortcut"; accel: string };
  appearance: { t: "appearance"; dark: boolean; accentColor?: string; reducedMotion?: boolean; reduceTransparency?: boolean; increaseContrast?: boolean; forcedColors?: boolean };
  power: { t: "power"; kind: "suspend" | "resume" | "lock-screen" | "unlock-screen"; user?: boolean };
  display: { t: "display"; kind?: string };
  "open-url": { t: "open-url"; url: string };
  reopen: { t: "reopen"; visible: boolean };
  "gpu-notice": { t: "gpu-notice"; kind: "software" | "adapter-changed" | "other"; adapter: string; backend: string; previous: string | null };
  inputhook: Extract<import("../bridge").EngineEvent, { t: "inputhook" }>;
  audio: Extract<import("../bridge").EngineEvent, { t: "audio" }>;
  mic: Extract<import("../bridge").EngineEvent, { t: "mic" }>;
  wake: Extract<import("../bridge").EngineEvent, { t: "wake" }>;
};

import { onEngineEvent as kernelOnEngineEvent } from "../kernel/bridge-io";

type BridgeModule = {
  engine?: EngineApi;
  onEngineEvent?: (t: string, handler: (event: any) => void) => () => void;
};

let bridge: BridgeModule | null = null;

const kernelOnEvent = kernelOnEngineEvent as (t: string, handler: (event: any) => void) => () => void;

export function attachEngine(module: object) {
  const next = module as BridgeModule;
  bridge = {
    engine: next.engine ?? bridge?.engine,
    onEngineEvent: kernelOnEvent,
  };
}

export function engine(): EngineApi | null {
  return bridge?.engine ?? null;
}

export function onEngine<K extends keyof EngineEventOf>(t: K, handler: (event: EngineEventOf[K]) => void): () => void {
  return kernelOnEvent(t, handler);
}

const warned = new Set<string>();

export function warnOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(`[platform] ${message}`);
}

export async function viaEngine<T>(name: string, call: (e: EngineApi) => Promise<T> | undefined, fallback: () => T | Promise<T>): Promise<T> {
  const e = engine();
  if (e) {
    try {
      const result = call(e);
      if (result !== undefined) return await result;
    } catch (error) {
      warnOnce(`engine-failed:${name}`, `engine ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return await fallback();
}
