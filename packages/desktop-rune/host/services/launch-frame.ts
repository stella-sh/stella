// The main window's first frame: the launch screen, committed as soon as the host runs, so the
// window never sits empty while Electron main's services boot and the UI loads (seconds on a slow
// PC). The app's first commit replaces it with LaunchSplash, drawn by the same `launchMark`.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement as h, type ReactNode } from "react";
import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths";
import type { engine as hostEngine } from "../bridge";
import { LAUNCH_COLORS, launchMark } from "../../ui/shell/launch-mark";
import { SHELL_TOPBAR_HEIGHT } from "../../ui/shell/metrics";

const MONA_SANS = join(import.meta.dir, "../../ui/theme/fonts/mona-sans.ttf");
/** How long the frame waits for its font and theme before drawing with what it has. */
const SETTLE_MS = 250;

const readUiState = async (): Promise<Record<string, string>> => {
  try {
    const parsed = JSON.parse(await readFile(join(resolveRuntimeStatePath(), "ui-state.json"), "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
};

/** Dark or light as the theme will resolve it (stella-boot.js's rule), from the saved choice and the system's. */
const resolveDark = (state: Record<string, string>, systemDark: boolean): boolean => {
  const theme = state["stella-theme-id"];
  if (theme === "noir" || theme === "dark") return true;
  if (theme === "pearl" || theme === "light") return false;
  const mode = state["stella-color-mode"] ?? (state["stella-onboarding-complete"] === "true" ? "dark" : "system");
  return mode === "system" ? systemDark : mode !== "light";
};

const within = <T>(promise: Promise<T>, fallback: T): Promise<T> =>
  Promise.race([promise.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), SETTLE_MS))]);

/** How long the frame waits for the engine to say whether this start is a quiet relaunch. */
const QUIET_WAIT_MS = 5_000;

/**
 * "hidden" (or another quiet relaunch) when this start is an update's relaunch of a Stella that wasn't
 * in front; null otherwise, or when the engine doesn't know the request. Waited for longer than the
 * look: showing a hidden Stella because the engine answered late is the wrong way to fail.
 */
const quietRelaunch = (engine: typeof hostEngine): Promise<string | null> =>
  Promise.race([
    engine.request<string | null>("launch.quiet").catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), QUIET_WAIT_MS)),
  ]);

const LAUNCH_APPEARANCE_SYMBOL = Symbol.for("stella.rune.launchAppearance");
const APPEARANCE_REV_SYMBOL = Symbol.for("stella.rune.appearanceRev");

/** The `<window id="main">` showing the launch screen in the theme the app will open in. */
export async function launchFrame(engine: typeof hostEngine): Promise<ReactNode> {
  const g = globalThis as Record<symbol, unknown>;
  const revBefore = Number(g[APPEARANCE_REV_SYMBOL] ?? 0);
  const [state, appearance, , quiet] = await Promise.all([
    within(readUiState(), {}),
    within(engine.appearance.get(), null),
    within(engine.fonts({ files: [MONA_SANS] }), null),
    // An update's relaunch of a hidden Stella: the window stays hidden until main presents it so
    // (a minimized one the engine minimizes once it has drawn; an engine without the request
    // answers an error: shown as before).
    quietRelaunch(engine),
  ]);
  if (appearance && Number(g[APPEARANCE_REV_SYMBOL] ?? 0) === revBefore) {
    g[LAUNCH_APPEARANCE_SYMBOL] = { appearance, rev: revBefore };
  }
  const dark = resolveDark(state, appearance?.dark ?? true);
  const c = dark ? LAUNCH_COLORS.dark : LAUNCH_COLORS.light;
  return h(
    "window",
    {
      id: "main",
      ...(quiet === "hidden" ? { visible: false } : {}),
      dark,
      titlebar: SHELL_TOPBAR_HEIGHT,
      titlebarControls: false,
    },
    h("col", { w: "full", h: "full", center: true, fill: c.bg, label: "Stella" }, launchMark(c.fg)),
  );
}
