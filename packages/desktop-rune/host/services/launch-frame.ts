import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement as h, type ReactNode } from "react";
import { resolveRuntimeStatePath } from "@stella/node-shared/home/stella-paths";
import { engineLaunchState } from "@stella/node-shared/shared/engine-native";
import type { engine as hostEngine } from "../bridge";
import { LAUNCH_COLORS, launchMark } from "../../ui/shell/launch-mark";
import { SHELL_TOPBAR_HEIGHT } from "../../ui/shell/metrics";

const MONA_SANS = join(import.meta.dir, "../../ui/theme/fonts/mona-sans.ttf");
const SETTLE_MS = 250;

const uiStateFile = () => join(resolveRuntimeStatePath(), "ui-state.json");
const asState = (parsed: unknown): Record<string, string> => (parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {});

const readUiState = async (): Promise<Record<string, string>> => {
  try {
    return asState(JSON.parse(await readFile(uiStateFile(), "utf8")));
  } catch {
    return {};
  }
};

const readUiStateSync = (): Record<string, string> => {
  try {
    return asState(JSON.parse(readFileSync(uiStateFile(), "utf8")));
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
  // On the engine's VM everything the frame needs is at hand without waiting for the engine loop, which is still setting up
  // the GPU: the boot goes on to the host runtime at once. The font is registered in order before the frame's commit.
  const known = engineLaunchState();
  const [state, appearance, , quiet] = known
    ? [readUiStateSync(), known.appearance, void engine.fonts({ files: [MONA_SANS] }).catch(() => {}), known.quiet]
    : await Promise.all([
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
