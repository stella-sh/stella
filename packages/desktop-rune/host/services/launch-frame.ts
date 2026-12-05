import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement as h, type ReactNode } from "react";
import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths";
import type { engine as hostEngine } from "../bridge";
import { LAUNCH_COLORS, launchMark } from "../../ui/shell/launch-mark";
import { SHELL_TOPBAR_HEIGHT } from "../../ui/shell/metrics";

const MONA_SANS = join(import.meta.dir, "../../ui/theme/fonts/mona-sans.ttf");
const SETTLE_MS = 250;

const readUiState = async (): Promise<Record<string, string>> => {
  try {
    const parsed = JSON.parse(await readFile(join(resolveRuntimeStatePath(), "ui-state.json"), "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
};

const resolveDark = (state: Record<string, string>, systemDark: boolean): boolean => {
  const theme = state["stella-theme-id"];
  if (theme === "noir" || theme === "dark") return true;
  if (theme === "pearl" || theme === "light") return false;
  const mode = state["stella-color-mode"] ?? (state["stella-onboarding-complete"] === "true" ? "dark" : "system");
  return mode === "system" ? systemDark : mode !== "light";
};

const within = <T>(promise: Promise<T>, fallback: T): Promise<T> =>
  Promise.race([promise.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), SETTLE_MS))]);

const QUIET_WAIT_MS = 5_000;

const quietRelaunch = (engine: typeof hostEngine): Promise<string | null> =>
  Promise.race([
    engine.request<string | null>("launch.quiet").catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), QUIET_WAIT_MS)),
  ]);

const LAUNCH_APPEARANCE_SYMBOL = Symbol.for("stella.rune.launchAppearance");
const APPEARANCE_REV_SYMBOL = Symbol.for("stella.rune.appearanceRev");

export async function launchFrame(engine: typeof hostEngine): Promise<ReactNode> {
  const g = globalThis as Record<symbol, unknown>;
  const revBefore = Number(g[APPEARANCE_REV_SYMBOL] ?? 0);
  const [state, appearance, , quiet] = await Promise.all([
    within(readUiState(), {}),
    within(engine.appearance.get(), null),
    within(engine.fonts({ files: [MONA_SANS] }), null),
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
