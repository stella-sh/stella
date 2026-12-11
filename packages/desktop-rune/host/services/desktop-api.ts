// `window.desktop` for a window's React tree: the desktop services' API modules (main/api), bound
// to that window. Calls run the services' own methods in this process; what crosses is a
// structured clone each way, as it would between processes.

import { ApiMethod, type Caller, type UiFacing } from "../../main/api/define.ts";
import type { DesktopServices } from "../../main/api/index.ts";
import { clone } from "../platform/clone";
import { BrowserWindow, hostWindows } from "../platform/browser-window";
import type { WebContents } from "../platform/web-contents";
import { desktopApiVault } from "../kernel/platform-vault";
import { currentHostScope } from "../kernel/host-scope";

export type DesktopApi = UiFacing<DesktopServices> & {
  platform: NodeJS.Platform;
  files: { getPathForFile(file: File): string };
};

let services: DesktopServices | null = null;
const apis = new Map<WebContents, DesktopApi>();

/** The services' API, once main has created them (main/bootstrap/ipc.js). */
export function installDesktopServices(installed: DesktopServices) {
  if (services) throw new Error("The desktop services are already installed.");
  services = installed;
  desktopApiVault.setProvider((contents) => rawDesktopApiFor(contents) as Record<string, any>, currentHostScope());
}

/** Releases this generation's desktop services and per-window API map on teardown (avoids ephemeron retention). */
export function resetDesktopServices() {
  services = null;
  apis.clear();
}

const toUiError = (error: unknown): Error => {
  if (error instanceof Error) {
    const copy = new Error(error.message);
    copy.name = error.name;
    const code = (error as { code?: unknown }).code;
    if (code !== undefined) (copy as { code?: unknown }).code = code;
    return copy;
  }
  return new Error(String(error));
};

const EMPTY_ARGS: unknown[] = [];
const cloneArgs = (args: unknown[]) => {
  const n = args.length;
  if (n === 0) return EMPTY_ARGS;
  if (n === 1) return [clone(args[0])];
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = clone(args[i]);
  return out;
};

const tagKind = <F extends Function>(fn: F, kind: "invoke" | "send" | "sync" | "event"): F => {
  (fn as unknown as { __stellaApiKind: string }).__stellaApiKind = kind;
  return fn;
};

function bind(method: unknown, caller: Caller): unknown {
  if (typeof method === "function") {
    const fn = method as (...args: unknown[]) => unknown;
    return tagKind((...args: unknown[]) => invoke(() => fn(...cloneArgs(args))), "invoke");
  }
  if (method instanceof ApiMethod) {
    const fn = method.fn;
    const run = method.withCaller
      ? (args: unknown[]) => fn!(caller, ...cloneArgs(args))
      : (args: unknown[]) => fn!(...cloneArgs(args));
    switch (method.kind) {
      case "invoke":
        return tagKind((...args: unknown[]) => invoke(() => run(args)), "invoke");
      case "send":
        return tagKind((...args: unknown[]) => { run(args); }, "send");
      case "sync":
        return tagKind((...args: unknown[]) => clone(run(args)), "sync");
      case "event": {
        const event = method.event!;
        return tagKind((listener: (...payload: unknown[]) => void) => caller.sender.uiEvents.on(event, listener), "event");
      }
    }
  }
  const namespace: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(method as Record<string, unknown>)) namespace[name] = bind(member, caller);
  return namespace;
}

async function invoke(run: () => unknown): Promise<unknown> {
  try {
    return clone(await run());
  } catch (error) {
    throw toUiError(error);
  }
}

export function rawDesktopApiFor(contents: WebContents): DesktopApi {
  let api = apis.get(contents);
  if (!api) {
    if (!services) throw new Error("The desktop services aren't installed yet.");
    api = {
      ...(bind(services, { sender: contents }) as UiFacing<DesktopServices>),
      platform: process.platform,
      files: {
        getPathForFile: tagKind(
          (file: File): string => (file as { path?: string } | null | undefined)?.path ?? "",
          "sync",
        ),
      },
    };
    apis.set(contents, api);
    contents.once("destroyed", () => { apis.delete(contents); });
  }
  return api;
}

export function desktopApiFor(contents: WebContents): DesktopApi {
  return desktopApiVault.forContents(contents) as DesktopApi;
}

export function uiStateSnapshot(contents: WebContents): Record<string, string> {
  try {
    return desktopApiFor(contents).uiState.snapshot();
  } catch {
    return {};
  }
}

const isAppWindow = (w: BrowserWindow, mode: string) => {
  const s = w.snapshot();
  return s.kind === "app" && s.mode === mode;
};

/** Resolves with the first Stella app window main creates (the "full" shell by default). */
export function firstAppWindow(mode = "full", timeoutMs = 60_000): Promise<BrowserWindow> {
  return new Promise((resolve, reject) => {
    const find = () => BrowserWindow.getAllWindows().find((w) => isAppWindow(w, mode));
    const existing = find();
    if (existing) return resolve(existing);
    const timer = setTimeout(() => { off(); reject(new Error(`No ${mode} window after ${timeoutMs} ms`)); }, timeoutMs);
    const off = hostWindows.subscribe(() => {
      const w = find();
      if (!w) return;
      clearTimeout(timer);
      off();
      resolve(w);
    });
  });
}
