import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewDispatchOptions, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Button, StellaMark } from "../kit";
import { fontSize, look, ThemeScope, useTokens } from "../theme";
import { ViewRoot } from "./ViewRenderer";
import { HtmlViewFrame } from "./HtmlViewFrame";
import { ViewFailed, ViewStoppedNote, viewStopped } from "./ViewProblemNote";

const FOOTER = look(fontSize.xs, 400);
const STELLA_URL = "https://stella.sh";
const ASK_TITLE_MAX = 90;

function makeYourOwnUrl(request: string): string {
  const url = new URL("/download", STELLA_URL);
  url.searchParams.set("ask", request);
  return url.toString();
}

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
  // An HTML view is drawn once its page is on screen, not when its source arrives (the boot screen and the cloud's picture wait for it).
  const [pageShown, setPageShown] = useState(false);
  const onPageShown = useCallback(() => setPageShown(true), []);
  const page = snapshot?.html && !snapshot.tree ? (snapshot as ViewSnapshot & { html: string }) : null;
  const drawn = page ? pageShown : !snapshot?.measuring && (!!snapshot?.tree || !!snapshot?.html || snapshot?.firstRenderMs != null);
  useEffect(() => {
    if (!drawn || document.documentElement.dataset.viewReady) return;
    dismissBoot();
    document.documentElement.dataset.viewReady = "true";
    performance.mark("stella-view-first-render");
  }, [drawn]);

  const dispatch = useCallback((handler: number, value?: unknown, opts?: ViewDispatchOptions) => views?.dispatch(filePath, handler, value, opts), [views, filePath]);
  const onSize = useCallback((w: number, h: number) => views?.viewport(filePath, Math.round(w), Math.round(h)), [views, filePath]);
  const subscribeCanvas = useCallback(
    (canvasId: number, listener: (commands: unknown) => boolean) => views?.subscribeCanvas?.(filePath, canvasId, listener) ?? (() => undefined),
    [views, filePath],
  );
  const bindCanvas = useCallback(
    (canvasId: number, binding: { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean } | null) =>
      views?.bindCanvas?.(filePath, canvasId, binding) ?? (() => undefined),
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
      {/* An HTML view is a whole page with its own margins and background, drawn edge to edge as in Stella's tab; a kit view sits in the page's column. */}
      <col grow={1} minH={0} w="full" {...(page ? {} : { maxW: 960 })} {...keys}>
        {page ? (
          <col grow={1} minH={0} w="full">
            <HtmlViewFrame id="shared-view-page" filePath={filePath} snapshot={page} theme={theme} title={title || undefined} onShown={onPageShown} />
          </col>
        ) : (
          <col grow={1} minH={0} w="full" px={20} pt={24} pb={12}>
            {snapshot?.html && !snapshot.tree ? (
              <HtmlViewFrame id="shared-view-page" filePath={filePath} snapshot={snapshot as ViewSnapshot & { html: string }} theme={theme} title={title || undefined} />
            ) : snapshot?.tree ? (
              <ViewRoot tree={snapshot.tree} dispatch={dispatch} scope="shared-view" onSize={onSize} subscribeCanvas={subscribeCanvas} bindCanvas={bindCanvas} />
            ) : problem ? (
              <col grow={1} center>
                <ViewFailed onRetry={() => views?.restart(filePath)} />
              </col>
            ) : null}
          </col>
        )}
        {snapshot?.tree && viewStopped(snapshot) ? <ViewStoppedNote id="shared-view-stopped" px={20} onRetry={() => views?.restart(filePath)} /> : null}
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
          <Button id="shared-view-make-your-own" variant="primary" size="lg" onPress={makeYourOwn}>
            {t("shell.display.viewShare.makeYourOwn")}
          </Button>
          )}
        </row>
      </col>
    </col>
  );
}
