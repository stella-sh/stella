// A Stella View opened from a share link (stella.sh/c/<slug>), for anyone, with no Stella account:
// the page the share Worker serves runs the view's program in PsychoScript's WebAssembly
// (web/share/entry.ts) and this draws it, full page, in Stella's look, light or dark as the
// visitor's system is. Its storage stays in the visitor's browser.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewDispatchOptions, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Button, IconButton, Icons, StellaMark } from "../kit";
import { font, fontSize, look, mix, ThemeScope, useTokens } from "../theme";
import { ViewRoot } from "./ViewRenderer";
import { HtmlViewFrame } from "./HtmlViewFrame";

const FOOTER = look(fontSize.xs, 400);
const PROBLEM = look(fontSize.sm, 400, { lh: 1.5, em: 0, family: font.mono });
const STELLA_URL = "https://stella.sh";
/** The longest title a "Make your own" request quotes; the whole request must fit stella.sh's 300 characters. */
const ASK_TITLE_MAX = 90;

/**
 * Where "Make your own" goes: stella.sh's download page carrying a request to copy this view, which
 * the download hands to Stella's first run (or the visitor's Stella, from the page's own link).
 */
function makeYourOwnUrl(request: string): string {
  const url = new URL("/download", STELLA_URL);
  url.searchParams.set("ask", request);
  return url.toString();
}

/** The loading screen the page's HTML shows until the view first draws (web/share/build.ts). */
function dismissBoot() {
  document.getElementById("boot")?.remove();
}

const darkQuery = () => (typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null);

function useSystemMode(): "light" | "dark" {
  const [dark, setDark] = useState(() => darkQuery()?.matches ?? false);
  useEffect(() => {
    const query = darkQuery();
    if (!query) return;
    const on = () => setDark(query.matches);
    query.addEventListener("change", on);
    return () => query.removeEventListener("change", on);
  }, []);
  return dark ? "dark" : "light";
}

/** `isPrivate`: the owner opening their own private link; it has nothing a visitor could copy. */
export function SharedViewPage({ filePath, title, isPrivate = false }: { filePath: string; title: string; isPrivate?: boolean }) {
  const mode = useSystemMode();
  return (
    <window id="main">
      <ThemeScope themeId="custom" mode={mode}>
        <SharedView filePath={filePath} title={title} isPrivate={isPrivate} />
      </ThemeScope>
    </window>
  );
}

function SharedView({ filePath, title, isPrivate }: { filePath: string; title: string; isPrivate: boolean }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views;
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "web" as const }), [tk]);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(null);

  useEffect(() => views?.subscribe(filePath, themeRef.current, setSnapshot), [views, filePath]);
  useEffect(() => {
    views?.theme(filePath, theme);
  }, [views, filePath, theme]);
  useEffect(() => {
    document.documentElement.style.colorScheme = tk.dark ? "dark" : "light";
    document.body.style.background = tk.c.background;
  }, [tk]);
  useEffect(() => {
    if (snapshot?.problem || snapshot?.status === "failed") dismissBoot();
  }, [snapshot?.problem, snapshot?.status]);
  // Drawn once: a tree, or a first render that drew nothing (`return null` is a finished render too).
  const drawn = !!snapshot?.tree || !!snapshot?.html || snapshot?.firstRenderMs != null;
  useEffect(() => {
    if (!drawn || document.documentElement.dataset.viewReady) return;
    dismissBoot();
    document.documentElement.dataset.viewReady = "true";
    // How long the link took to show the view, for anyone measuring it.
    performance.mark("stella-view-first-render");
  }, [drawn]);

  const dispatch = useCallback((handler: number, value?: unknown, opts?: ViewDispatchOptions) => views?.dispatch(filePath, handler, value, opts), [views, filePath]);
  const onSize = useCallback((w: number, h: number) => views?.viewport(filePath, Math.round(w), Math.round(h)), [views, filePath]);
  const subscribeCanvas = useCallback(
    (canvasId: number, listener: (commands: unknown) => boolean) => views?.subscribeCanvas?.(filePath, canvasId, listener) ?? (() => undefined),
    [views, filePath],
  );
  const problem = snapshot?.problem ?? null;
  const makeYourOwn = useCallback(() => {
    const name = title.trim().length > ASK_TITLE_MAX ? `${title.trim().slice(0, ASK_TITLE_MAX - 1).trimEnd()}…` : title.trim();
    const page = `${location.origin}${location.pathname}`;
    window.open(makeYourOwnUrl(t("shell.display.viewShare.makeYourOwnAsk", { title: name || "Stella View", url: page })), "_blank", "noopener,noreferrer");
  }, [t, title]);
  const keys = snapshot?.keys.length ? { focusable: true, autoFocus: true, keys: [...snapshot.keys], onKey: (e: { chord: string }) => views?.key(filePath, e.chord) } : {};

  return (
    <col grow={1} w="full" minH={0} fill={tk.c.background} align="center">
      <col grow={1} minH={0} w="full" maxW={960} {...keys}>
        <col grow={1} minH={0} w="full" px={20} pt={24} pb={12}>
          {snapshot?.html && !snapshot.tree ? (
            <HtmlViewFrame id="shared-view-page" filePath={filePath} snapshot={snapshot as ViewSnapshot & { html: string }} theme={theme} title={title || undefined} />
          ) : snapshot?.tree ? <ViewRoot tree={snapshot.tree} dispatch={dispatch} scope="shared-view" onSize={onSize} subscribeCanvas={subscribeCanvas} /> : null}
        </col>
        {problem ? (
          <row role="alert" shrink={false} mx={20} px={12} py={8} gap={8} align="start" radius={10} fill={mix(tk.c.destructive, 8, tk.c.background)} border={mix(tk.c.destructive, 30, tk.c.background)}>
            <text {...PROBLEM} color={tk.c.foreground} grow={1} selectable maxLines={6} truncate>
              {problem.message}
            </text>
            <IconButton id="shared-view-restart" icon={Icons.stella.RotateCcw} label={t("common.tryAgain")} size={22} onPress={() => views?.restart(filePath)} />
          </row>
        ) : null}
        {/* The page's own footer (the cloud's picture of a view leaves it out: workers/browser-gateway/src/view-capture.ts). */}
        {/* For a visitor without Stella: where it came from, and a way to have one of their own. */}
        <row role="contentinfo" shrink={false} w="full" align="center" gap={12} px={20} py={12}>
          <row grow={1} minW={0} align="center" gap={6}>
            <StellaMark size={14} />
            <text
              {...FOOTER}
              color={tk.c.mutedForeground}
              nowrap
              truncate
              spans={[{ t: t("shell.display.viewShare.madeWithStella"), href: STELLA_URL }]}
              onLink={(href: string) => window.open(href, "_blank", "noopener,noreferrer")}
            />
          </row>
          {isPrivate ? null : (
          <Button id="shared-view-make-your-own" variant="primary" size="large" onPress={makeYourOwn}>
            {t("shell.display.viewShare.makeYourOwn")}
          </Button>
          )}
        </row>
      </col>
    </col>
  );
}
