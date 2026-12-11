import { Component, useEffect, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import { fileURLToPath } from "node:url";
import { FONT_FILES } from "../theme/fonts";
import { font } from "../theme/scale";
import { useTokens } from "../theme/ThemeProvider";
import { ThemeBackdrop } from "../theme/ThemeBackdrop";
import { useTheme } from "@/context/theme-context";
import { failLook, loadLook, useLookState, tryOnRing } from "./store";
import { WithChat } from "./chat-reach";
import { warmLookTransition } from "./transition";
import type { LookDefinition, LookId } from "./types";

const host = () => (globalThis as { stella?: typeof stella }).stella;

/** A font file imported by a look (`import face from "./face.ttf"`), as a path the engine reads. */
export const fontFile = (imported: string) => (imported.startsWith("file:") ? fileURLToPath(imported) : imported);

/**
 * Catches a look's own part failing to draw: the look comes off and Stella is itself again, with
 * what the user was doing intact, rather than the window's error screen.
 */
class LookBoundary extends Component<{ look: LookId; fallback?: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    console.error(`[looks] ${this.props.look} failed while drawing:`, error);
    failLook(this.props.look);
  }
  override render() {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}

function part(look: LookDefinition, Part: ComponentType | undefined, fallback?: ReactNode) {
  if (!Part) return fallback ?? null;
  return (
    <LookBoundary key={look.id} look={look.id} fallback={fallback}>
      <Part />
    </LookBoundary>
  );
}

/** What is behind everything: the look's scene, or the theme's gradient. */
export function LookBackdrop() {
  const look = useTokens().look;
  const { gradientMode, gradientColor } = useTheme();
  const theme = <ThemeBackdrop mode={gradientMode} colorMode={gradientColor} />;
  return look ? part(look, look.Backdrop, theme) : theme;
}

/** The look's column docked at the window's start edge, beside the chat, under the chat's runtime. */
export function LookDock() {
  const look = useTokens().look;
  return look?.Dock ? <WithChat>{part(look, look.Dock)}</WithChat> : null;
}

/** The look's layer over the app, under dialogs, menus and toasts. */
export function LookOverlay() {
  const look = useTokens().look;
  return look ? part(look, look.Overlay) : null;
}

/** A column or band the look docks at that side of the app's content region, under the chat's runtime so its panels can read what Stella is doing. */
export function LookSideDock({ side }: { side: "end" | "top" | "bottom" }) {
  const look = useTokens().look;
  const Part = look?.layout?.docks?.[side];
  return look && Part ? <WithChat>{part(look, Part)}</WithChat> : null;
}

/** The look's stand-in for the empty chat's greeting, or `children`. */
export function LookEmptyChat({ children }: { children: ReactNode }) {
  const look = useTokens().look;
  return look?.EmptyChat ? part(look, look.EmptyChat, children) : <>{children}</>;
}

/**
 * The parts of a look that are not drawn by React: its fonts and its element styler. Mounted once,
 * in the main window. Both are set again whenever this mounts, since a hot swap retires the
 * functions the previous interface handed to the host.
 */
export function LookRuntime() {
  const tokens = useTokens();
  const look = tokens.look ?? null;
  const { tryOn, kept } = useLookState();

  const fontsOf = useRef<LookId | null>(null);
  useLayoutEffect(() => {
    const fonts = look?.fonts;
    if (!fonts && fontsOf.current === null) return;
    fontsOf.current = fonts ? look.id : null;
    void host()
      ?.engine.fonts({ files: fonts ? [...FONT_FILES, ...fonts.files.map(fontFile)] : FONT_FILES, sans: fonts?.sans ?? font.sans, mono: fonts?.mono ?? font.mono })
      .catch(() => {});
  }, [look]);

  useLayoutEffect(() => {
    let styler = null;
    if (look?.styler) {
      try {
        styler = look.styler(tokens);
      } catch (error) {
        console.error(`[looks] ${look.id} styler failed:`, error);
        failLook(look.id);
      }
    }
    host()?.setElementStyler?.(styler);
  }, [look, tokens]);

  // While trying looks on, the others are a click away: their modules load now and the transition is warm.
  const trying = tryOn !== null;
  useEffect(() => {
    if (!trying) return;
    warmLookTransition();
    for (const id of tryOnRing(kept)) void loadLook(id);
  }, [trying, kept]);

  return null;
}
