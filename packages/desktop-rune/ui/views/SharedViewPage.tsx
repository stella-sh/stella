import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TogetherRoom } from "@stella/views/together";
import { useT } from "@/shared/i18n";
import { Button, StellaMark } from "../kit";
import { fontSize, look, ThemeScope, useTokens } from "../theme";
import { TogetherPeople, useTogetherSnapshot } from "./Together";
import { ViewRoot } from "./ViewRenderer";
import { HtmlViewFrame, isScriptedPage } from "./HtmlViewFrame";
import type { ViewSnapshot } from "@stella/views/session";
import { ViewFailed, ViewStoppedNote, viewStopped } from "./ViewProblemNote";
import { SHARED_VIEW_OPEN_SUFFIX } from "@stella/contracts/view-share";

const FOOTER = look(fontSize.xs, 400);
const STELLA_URL = "https://stella.sh";
const ASK_TITLE_MAX = 90;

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

export function SharedViewPage({ filePath, title, isPrivate = false, room = null, onRename }: { filePath: string; title: string; isPrivate?: boolean; room?: TogetherRoom | null; onRename?: (name: string) => void }) {
  const mode = useSystemMode();
  return (
    <window id="main">
      <ThemeScope themeId="custom" mode={mode}>
        {room ? (
          <TogetherView filePath={filePath} title={title} room={room} onRename={onRename} />
        ) : (
          <SharedView filePath={filePath} title={title} isPrivate={isPrivate} />
        )}
      </ThemeScope>
    </window>
  );
}

const TOGETHER_NOTE = look(fontSize.lg, 600);

/** An App used together: opened once its shared values are here, and gone when its owner stops sharing. */
function TogetherView({ filePath, title, room, onRename }: { filePath: string; title: string; room: TogetherRoom; onRename?: (name: string) => void }) {
  const t = useT();
  const tk = useTokens();
  const snapshot = useTogetherSnapshot(room);
  const over = snapshot.connection === "ended" || snapshot.connection === "full";
  useEffect(() => {
    if (over) dismissBoot();
  }, [over]);
  if (over) {
    return (
      <col grow={1} w="full" center pad={24} fill={tk.c.background}>
        <text {...TOGETHER_NOTE} color={tk.c.textStrong} align="center">
          {t(snapshot.connection === "ended" ? "shell.display.viewShare.togetherEnded" : "shell.display.viewShare.togetherFull")}
        </text>
      </col>
    );
  }
  if (!room.saved()) return null;
  return <SharedView filePath={filePath} title={title} isPrivate={false} people={<TogetherPeople id="shared-view-people" snapshot={snapshot} onRename={onRename} />} />;
}

function SharedView({ filePath, title, isPrivate, people = null }: { filePath: string; title: string; isPrivate: boolean; people?: ReactNode }) {  const t = useT();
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
  // A scripted page is drawn once its page is on screen, not when its source arrives (the boot screen and the cloud's picture wait for it).
  const [pageShown, setPageShown] = useState(false);
  const onPageShown = useCallback(() => setPageShown(true), []);
  const page = isScriptedPage(snapshot) ? snapshot : null;
  const rune = typeof snapshot?.tree === "object" && snapshot.tree?.t === "Rune";
  const drawn = page ? pageShown : !snapshot?.measuring && (!!snapshot?.tree || snapshot?.firstRenderMs != null);
  useEffect(() => {
    if (!drawn || document.documentElement.dataset.viewReady) return;
    dismissBoot();
    document.documentElement.dataset.viewReady = "true";
    performance.mark("stella-view-first-render");
  }, [drawn]);

  const dispatch = useCallback((handler: number, value?: unknown) => views?.dispatch(filePath, handler, value), [views, filePath]);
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
  const openInStella = useCallback(() => {
    const name = title.trim().length > ASK_TITLE_MAX ? `${title.trim().slice(0, ASK_TITLE_MAX - 1).trimEnd()}…` : title.trim();
    const page = `${location.origin}${location.pathname.replace(/\/+$/u, "")}`;
    const open = new URL(`${page}${SHARED_VIEW_OPEN_SUFFIX}`);
    open.searchParams.set("ask", t("shell.display.viewShare.makeYourOwnAsk", { title: name || "Stella View", url: page }));
    const ref = new URLSearchParams(location.search).get("ref");
    if (ref) open.searchParams.set("ref", ref);
    location.assign(open.toString());
  }, [t, title]);
  const keys = snapshot?.keys.length ? { focusable: true, autoFocus: true, keys: [...snapshot.keys], onKey: (e: { chord: string }) => views?.key(filePath, e.chord) } : {};

  return (
    <col grow={1} w="full" minH={0} fill={tk.c.background} align="center">
      {people ? (
        <row shrink={false} w="full" h={48} align="center" px={20}>
          {people}
        </row>
      ) : null}
      {/* HTML and Rune Views are whole pages with their own margins and backgrounds, drawn edge to edge as in Stella's tab; a kit view sits in the page's column. */}
      <col grow={1} minH={0} w="full" {...(page || rune ? {} : { maxW: 960 })} {...keys}>
        {page ? (
          <col grow={1} minH={0} w="full">
            <HtmlViewFrame id="shared-view-page" filePath={filePath} snapshot={page} theme={theme} title={title || undefined} onShown={onPageShown} />
          </col>
        ) : (
          <col grow={1} minH={0} w="full" {...(rune ? {} : { px: 20, pt: 24, pb: 12 })}>
            {snapshot?.tree ? (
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
          {isPrivate || people ? null : (
          <Button id="shared-view-open-in-stella" variant="primary" size="lg" onPress={openInStella}>
            {t("shell.display.viewShare.openInStella")}
          </Button>
          )}
        </row>
      </col>
    </col>
  );
}
