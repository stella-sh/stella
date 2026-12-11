import { useRef, useSyncExternalStore } from "react";
import type { ThemeColors } from "@stella/theme";
import { buildTokens, type MaterialPrefs, type Tokens } from "../theme/tokens";
import { failLook, lookDefinition, useLookState } from "./store";
import type { LookDefinition } from "./types";

type TokenInput = { themeId: string; colors: ThemeColors; dark: boolean; flat: boolean; material: MaterialPrefs };

/**
 * The tokens a look draws with: its palette for the mode (the user's mode when the look draws it,
 * else the look's own) through the standard derivation, then the look's own last word. A look
 * without a palette keeps the user's theme.
 */
export function lookTokens(look: LookDefinition, base: TokenInput): Tokens {
  const wanted = base.dark ? "dark" : "light";
  const mode = look.modes.includes(wanted) ? wanted : (look.modes[0] ?? wanted);
  const palette = look.palette?.[mode];
  const built = buildTokens({
    themeId: palette ? `look:${look.id}` : base.themeId,
    colors: palette ?? base.colors,
    dark: mode === "dark",
    flat: palette ? (look.flat ?? true) : base.flat,
    material: base.material,
  });
  const tokens: Tokens = { ...built, look };
  let final = tokens;
  try {
    final = look.tokens?.(tokens) ?? tokens;
  } catch (error) {
    console.error(`[looks] ${look.id} failed on its tokens:`, error);
    queueMicrotask(() => failLook(look.id));
  }
  return final.look === look ? final : { ...final, look };
}

/**
 * The definition of the look being worn. While a newly chosen look's module loads, the one shown
 * stays; `pending` is only the launch case, a kept look whose module is not in for the first frame.
 */
export function useWornLook(): { look: LookDefinition | null; pending: boolean } {
  const { worn } = useLookState();
  const shown = useRef<LookDefinition | null | undefined>(undefined);
  const definition = lookDefinition(worn);
  if (definition !== undefined) shown.current = definition;
  return { look: shown.current ?? null, pending: shown.current === undefined };
}

const STILL = { subscribe: () => () => {}, get: () => 0 };

/** The worn look's revision (`LookDefinition.revision`): the tokens are derived again when it changes. */
export function useLookRevision(look: LookDefinition | null): number {
  const { subscribe, get } = look?.revision ?? STILL;
  return useSyncExternalStore(subscribe, get, get);
}
