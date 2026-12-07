import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths";
import path from "node:path";
import { app } from "../platform/app";
import { installFdSockets } from "../platform/fd-socket";
import { displaysSeeded, refreshDisplays } from "../platform/screen";
import { attachEngine, engine } from "../platform/engine";
import { nativeTheme } from "../platform/native";
import { applyUiEnv } from "./ui-env";
import { applyRuneProcessEnv } from "./process-env";
import { bootMark } from "./boot-trace";
import { resetBootstrapReady, waitMainEntryReady } from "./main-context";
import { currentHostScope, runInHostScope } from "../kernel/host-scope";
import type { HostHandover } from "../kernel/handover";
import type { Appearance as EngineAppearance } from "../kernel/bridge-io";

type Appearance = EngineAppearance;

/** How the first UI render learns the engine's real displays and appearance: `answered` once the engine replied with both. */
export type EngineSettling = { settled: Promise<boolean>; answered(): boolean };

const appearanceFile = () => path.join(resolveRuntimeStatePath(), "appearance.json");

/** The system appearance the engine reported last run, for booting before it answers (it does once its window is up). */
function lastRunAppearance(): Appearance | null {
  try {
    const a = JSON.parse(readFileSync(appearanceFile(), "utf8")) as Appearance;
    return typeof a?.dark === "boolean" && typeof a.reduceTransparency === "boolean" ? a : null;
  } catch {
    return null;
  }
}

function keepAppearance(a: Appearance, last: Appearance | null) {
  const text = JSON.stringify(a);
  if (last && JSON.stringify(last) === text) return;
  const file = appearanceFile();
  const tmp = `${file}.${process.pid}.tmp`;
  void writeFile(tmp, text).then(() => rename(tmp, file)).catch(() => {});
}

export const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");

export type MainBootOptions = {
  bridge?: Parameters<typeof attachEngine>[0];
  exit(code: number): void;
  handover?: HostHandover | null;
};

export async function bootMain(options: MainBootOptions): Promise<void> {
  const started = performance.now();
  const bootScope = currentHostScope();
  const isSwap = Boolean(options.handover);
  if (options.bridge) attachEngine(options.bridge);
  const rootPackage = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
  app.configure({ appPath: REPO_ROOT, version: rootPackage.version });
  app.hooks.exit = options.exit;
  applyUiEnv();
  applyRuneProcessEnv();
  if (!isSwap) {
    installFdSockets();
    bootMark("main-env");
  }

  let engineSettled: Promise<boolean> | null = null;
  let answered = () => false;
  let settledKnown = process.platform === "win32";
  if (!isSwap) {
    const live = engine();
    if (live) {
      const g = globalThis as Record<symbol, unknown>;
      const appearanceSymbol = Symbol.for("stella.rune.launchAppearance");
      const appearanceRevSymbol = Symbol.for("stella.rune.appearanceRev");
      const cached = g[appearanceSymbol] as
        | { appearance: { dark: boolean; reducedMotion: boolean }; rev: number }
        | undefined;
      delete g[appearanceSymbol];
      const currentRev = Number(g[appearanceRevSymbol] ?? 0);
      const useCached = Boolean(cached && cached.rev === currentRev);
      if (useCached && cached) {
        nativeTheme.setSystemAppearance(cached.appearance);
      }
      const lastAppearance = process.platform === "win32" ? null : lastRunAppearance();
      if (useCached && cached) keepAppearance(cached.appearance as Appearance, lastAppearance);
      else if (lastAppearance) nativeTheme.setSystemAppearance(lastAppearance);
      if ((useCached || lastAppearance) && displaysSeeded()) settledKnown = true;
      if (!useCached && process.platform === "win32") {
        try {
          const ffi = require("bun:ffi") as {
            dlopen: (p: string, s: Record<string, { args: string[]; returns: string }>) => { symbols: Record<string, (...a: unknown[]) => number> };
            ptr: (b: ArrayBufferView) => number;
          };
          const advapi = ffi.dlopen("advapi32.dll", {
            RegGetValueW: { args: ["u64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
          });
          const HKEY_CURRENT_USER = 0xFFFFFFFF80000001n;
          const RRF_RT_REG_DWORD = 0x00000010;
          const subKey = Buffer.from("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0", "utf16le");
          const valName = Buffer.from("AppsUseLightTheme\0", "utf16le");
          const outVal = new Uint32Array(1);
          const outSize = new Uint32Array([4]);
          const rc = advapi.symbols.RegGetValueW!(HKEY_CURRENT_USER, ffi.ptr(subKey), ffi.ptr(valName), RRF_RT_REG_DWORD, 0, ffi.ptr(outVal), ffi.ptr(outSize));
          if (rc === 0) {
            nativeTheme.setSystemAppearance({ dark: outVal[0] === 0, reducedMotion: false });
          }
        } catch {}
      }

      const takeAppearance = (a: Appearance) => {
        if (process.platform !== "win32") keepAppearance(a, lastAppearance);
        if (Number(g[appearanceRevSymbol] ?? 0) === currentRev) {
          nativeTheme.setSystemAppearance(a);
        }
      };
      const settled = useCached
        ? refreshDisplays()
        : Promise.all([refreshDisplays(), live.appearance.get().then(takeAppearance).catch(() => {})]);
      let replied = false;
      engineSettled = Promise.race([
        settled.then(() => {
          replied = true;
          return false;
        }),
        Bun.sleep(3000).then(() => true),
      ]);
      answered = () => replied;
    }
  }

  const ready = resetBootstrapReady(options.handover ?? null);
  await runInHostScope(bootScope, () => import("../../main/main.ts"));
  if (!isSwap) bootMark("main-entry-imported");

  if (engineSettled) {
    if (settledKnown) {
      void engineSettled.then((timedOut) => {
        if (timedOut) console.error("[host] the engine did not answer displays/appearance within 3 s; booting with defaults");
      });
      (globalThis as Record<symbol, unknown>)[Symbol.for("stella.rune.engineSettling")] = { settled: engineSettled, answered } satisfies EngineSettling;
      bootMark("engine-settled-async");
    } else {
      const timedOut = await engineSettled;
      if (timedOut) console.error("[host] the engine did not answer displays/appearance within 3 s; booting with defaults");
      bootMark("engine-settled");
    }
  }

  const entryReady = waitMainEntryReady();
  if (entryReady) {
    await entryReady;
  } else {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await runInHostScope(bootScope, async () => {
    if (!app.isReady()) app.markReady();
    await ready;
  });
  console.error(`[host] main ${isSwap ? "swapped" : "evaluated"} in ${(performance.now() - started).toFixed(0)} ms`);
}
