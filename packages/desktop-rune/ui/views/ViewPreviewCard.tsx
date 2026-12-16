import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ViewChild } from "@stella/views/protocol";
import type { ViewRelease } from "@stella/views/session";
import { viewLiveKey } from "@stella/views/paths";
import { useT } from "@/shared/i18n";
import { Icon, Icons, useRetainedSurfaceActive, useSurfaceCovered, withStroke } from "../kit";
import { EVIDENCE_TILE_WIDTH } from "@stella/contracts/chat-evidence";
import { derive, fontSize, mixOklch, radius, useTokens } from "../theme";
import { MEDIA_TILE_HEIGHT } from "../chat/evidence/MediaTile";
import { useChatRowVisible } from "../chat/row-visibility";
import { ViewRoot } from "./ViewRenderer";
import { HtmlViewFrame, isFramePage, nativeHtmlViews, phonePlatform, type FramePage } from "./HtmlViewFrame";
import { RunePageFrame } from "./RunePageFrame";
import type { ViewSnapshot } from "@stella/views/session";
import { ownViewDriveOpener } from "./view-drive-access";
import { onPhone, usePhoneSafeTop } from "../shell/phone";
import { PHONE_TOPBAR_H } from "../shell/metrics";
import { useComposerAreaTop } from "../shell/workspace-stage/viewer-geometry";
import type { Layout } from "../../host/rune-jsx/props";

export const VIEW_TILE_W = EVIDENCE_TILE_WIDTH.page;
const DESIGN_W = 400;
const DESIGN_H = (DESIGN_W * MEDIA_TILE_HEIGHT) / VIEW_TILE_W;
const DESIGN_PAD = 16;
const SCALE = VIEW_TILE_W / DESIGN_W;
const SETTLE_MS = 900;
const STILLS_MAX = 96;
const TILE_FILL = { left: 0, top: 0, right: 0, bottom: 0 } as const;
const PAGE_IN_BORDER = { left: 1, top: 1, right: 1, bottom: 1 } as const;
/** How long after its page loads a phone card's press area comes over it (the page has shown by then). */
const PAGE_ARM_MS = 300;
/** The page shows and hides at once as the tile meets the bars (a native view can't fade). */
const PAGE_SHOW = { dur: 0 } as const;
const NOOP = () => undefined;
const STILL = { still: true } as const;

const FOLLOW_MS = 250;

type Still = { tree: ViewChild; filePath: string; sourceHash: string | null; at: number | null };
const stills = new Map<string, Still>();
const stillListeners = new Map<string, Set<() => void>>();
const stillKey = (filePath: string, dark: boolean) => `${filePath}\n${dark ? "dark" : "light"}`;
const attemptKey = (key: string, version: number) => `${key}\n${version}`;
const attempts = new Map<string, number>();

const historyRevs = new Map<string, number>();
let historyRevAll = 0;
const historyListeners = new Set<() => void>();
const historyRev = (filePath: string) => historyRevAll + (historyRevs.get(viewLiveKey(filePath)) ?? 0);
const writtenAtByFile = new Map<string, Map<string, number>>();
let historyWatched = false;
function watchHistory(): void {
  const views = globalThis.stella.views;
  if (historyWatched || !views?.onHistory) return;
  historyWatched = true;
  views.onHistory((changed) => {
    if (changed === "*") {
      historyRevAll += 1;
      writtenAtByFile.clear();
    } else {
      historyRevs.set(changed, (historyRevs.get(changed) ?? 0) + 1);
      writtenAtByFile.delete(changed);
    }
    for (const [key, still] of stills) {
      if (changed !== "*" && viewLiveKey(still.filePath) !== changed) continue;
      if (still.sourceHash !== null) still.at = writtenAt(still.filePath, still.sourceHash);
      for (const listener of stillListeners.get(key) ?? []) listener();
    }
    for (const listener of historyListeners) listener();
  });
}
function subscribeHistory(listener: () => void): () => void {
  watchHistory();
  historyListeners.add(listener);
  return () => historyListeners.delete(listener);
}
const useHistoryRev = (filePath: string) => useSyncExternalStore(subscribeHistory, () => historyRev(filePath), () => 0);
function writtenAt(filePath: string, sourceHash: string): number | null {
  const views = globalThis.stella.views;
  if (!views?.history) return null;
  watchHistory();
  const live = viewLiveKey(filePath);
  let byHash = writtenAtByFile.get(live);
  if (!byHash) {
    byHash = new Map();
    for (const version of views.history(filePath)) {
      const dash = version.id.indexOf("-");
      const hash = dash < 0 ? "" : version.id.slice(dash + 1);
      if (hash) byHash.set(hash, Math.max(byHash.get(hash) ?? 0, version.createdAt));
    }
    writtenAtByFile.set(live, byHash);
  }
  return byHash.get(sourceHash) ?? null;
}

function keepStill(key: string, filePath: string, tree: ViewChild, sourceHash: string | null): void {
  const prior = stills.get(key);
  const at = prior && prior.sourceHash === sourceHash && sourceHash !== null ? prior.at : sourceHash ? writtenAt(filePath, sourceHash) : null;
  stills.delete(key);
  stills.set(key, { tree, filePath, sourceHash, at });
  if (stills.size > STILLS_MAX) {
    const evicted = stills.keys().next().value!;
    const gone = stills.get(evicted)!.filePath;
    stills.delete(evicted);
    for (const tried of attempts.keys()) if (tried.startsWith(`${evicted}\n`)) attempts.delete(tried);
    let kept = false;
    for (const still of stills.values()) if (still.filePath === gone) kept = true;
    if (!kept) writtenAtByFile.delete(viewLiveKey(gone));
  }
  for (const listener of stillListeners.get(key) ?? []) listener();
}
function onStill(key: string, listener: () => void): () => void {
  let set = stillListeners.get(key);
  if (!set) stillListeners.set(key, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) stillListeners.delete(key);
  };
}
/** An open view's screens reach its chat card once they've held this long: typing or dragging in it keeps only the last. */
const SCREEN_QUIET_MS = 500;
/** The latest screen of each open view not handed to its card yet, by still key. */
const pendingScreens = new Map<string, { filePath: string; tree: ViewChild; sourceHash: string | null; timer: ReturnType<typeof setTimeout> }>();
function keepScreen(key: string) {
  const p = pendingScreens.get(key);
  if (!p) return;
  pendingScreens.delete(key);
  clearTimeout(p.timer);
  keepStill(key, p.filePath, p.tree, p.sourceHash);
}
/**
 * A screen of the live view from the surface showing it (with the snapshot's `sourceHash`), so its
 * chat card keeps up: the latest one, once the screens pause (or the view is hidden or closed,
 * `flushViewScreen`), so a view redrawn on every keystroke doesn't redraw its card with it.
 */
export function noteViewScreen(filePath: string, dark: boolean, tree: ViewChild, sourceHash?: string): void {
  const key = stillKey(filePath, dark);
  const prior = pendingScreens.get(key);
  if (prior) clearTimeout(prior.timer);
  pendingScreens.set(key, { filePath, tree, sourceHash: sourceHash ?? null, timer: setTimeout(() => keepScreen(key), SCREEN_QUIET_MS) });
}
/** Hands the view's waiting screen (either theme) to its chat card now: the view went out of sight or closed. */
export function flushViewScreen(filePath: string): void {
  for (const [key, p] of [...pendingScreens]) if (p.filePath === filePath) keepScreen(key);
}
/**
 * A still is current for a card only when its source is known to be at least the card's version.
 * One whose source no version names still shows (a picture of the view, not proof of the newest one).
 */
const current = (still: Still | undefined, version: number): ViewChild | null => (still && still.at !== null && still.at >= version ? still.tree : null);

export const ViewPreviewCard = memo(function ViewPreviewCard({ filePath, title, version, onOpen }: { filePath: string; title: string; version: number; onOpen: () => void }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views;
  const key = stillKey(filePath, tk.dark);
  const [still, setStill] = useState<ViewChild | null>(() => current(stills.get(key), version) ?? stills.get(key)?.tree ?? null);
  // A kept still is drawn once and cached as one bitmap (`cache`), so scrolling past a row of
  // view tiles composites one quad per tile rather than every scaled node in it.
  const [settled, setSettled] = useState(() => stills.has(key));
  const [failed, setFailed] = useState(false);
  const [rune, setRune] = useState<ViewSnapshot | null>(null);
  const [page, setPage] = useState<FramePage | null>(null);
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: phonePlatform() ?? "desktop" as const }), [tk]);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const active = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const inViewport = useChatRowVisible();
  const onScreen = active && !covered && inViewport;
  const rev = useHistoryRev(filePath);
  const ranAt = attempts.get(attemptKey(key, version));
  const ranThisRev = ranAt !== undefined && ranAt === rev;
  const kept = current(stills.get(key), version) !== null || (ranThisRev && stills.has(key));
  useEffect(() => {
    const next = current(stills.get(key), version) ?? stills.get(key)?.tree ?? null;
    setStill(next);
    setSettled(next !== null);
    setFailed(false);
    setRune(null);
    setPage(null);
  }, [key, version]);
  useEffect(() => {
    if (!onScreen) return;
    let timer: number | null = null;
    const show = () => {
      timer = null;
      const ran = attempts.has(attemptKey(key, version));
      const latest = current(stills.get(key), version) ?? (ran ? (stills.get(key)?.tree ?? null) : null);
      if (latest) setStill(latest);
    };
    show();
    const stop = onStill(key, () => {
      timer ??= window.setTimeout(show, FOLLOW_MS);
    });
    return () => {
      stop();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [key, version, onScreen]);
  useEffect(() => {
    if (!views || kept || !onScreen) return;
    let firstAt: number | null = null;
    let last: ViewChild | null = null;
    let lastHash: string | null = null;
    const startedAt = rev;
    let release: ViewRelease | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      timer = null;
      if (last) {
        keepStill(key, filePath, last, lastHash);
        // Ran for this version: whatever its source resolves to, the card doesn't run again for it until a version arrives.
        attempts.set(attemptKey(key, version), startedAt);
        setSettled(true);
      }
      release?.();
      release = null;
    };
    const running = Boolean(views.snapshot(filePath)?.tree);
    let pad = DESIGN_PAD;
    release = views.subscribe(filePath, themeRef.current, (snapshot) => {
      setRune(snapshot.rune ? snapshot : null);
      if (snapshot.rune) {
        setPage(null);
        return;
      }
      if (isFramePage(snapshot)) {
        setPage(snapshot);
        return;
      }
      if (!snapshot.tree) {
        if (snapshot.problem) setFailed(true);
        return;
      }
      setPage(null);
      if (!running && pad && typeof snapshot.tree === "object" && snapshot.tree.t === "Rune") {
        pad = 0;
        views.viewport(filePath, DESIGN_W, DESIGN_H);
      }
      last = snapshot.tree;
      lastHash = snapshot.sourceHash ?? null;
      setStill(snapshot.tree);
      if (firstAt === null) {
        firstAt = Date.now();
        timer = setTimeout(finish, SETTLE_MS);
      }
    }, { still: true });
    if (!running && pad) views.viewport(filePath, DESIGN_W - pad * 2, DESIGN_H - pad * 2);
    return () => {
      if (timer) clearTimeout(timer);
      release?.();
    };
  }, [views, filePath, key, version, kept, onScreen, rev]);

  const hover = derive(tk, "view-preview-card", (k) => ({ hover: mixOklch(k.c.foreground, 6, "transparent") }));
  const scope = useMemo(() => `view-still-${filePath.replace(/[^\w-]/gu, "_").slice(-60)}`, [filePath]);
  const open = useCallback(() => onOpen(), [onOpen]);
  // Games use the WebView even on newer phones, with a short settle window.
  // A phone engine without `<htmlpage>` (the 1.1.9 binary) has no engine page to draw a still
  // with: its WebView shows the page, laid out at the still's width and scaled to the tile, with
  // calls refused. The WebView leaves out whatever Rune
  // paints over it, so the tile's border is the box's own, under the page, which sits 1 pt inside.
  // The tile's press (and the chat's scroll) stays Rune's through the clear press area over the
  // page, which comes only once the page has shown: the engine hides a native view whose every
  // probe point finds something else on top until it has once found the view itself there
  // (mobile native.rs check_covers); after that an element in its own layer doesn't hide it.
  const phonePage = page && onScreen && onPhone() && (page.game !== undefined || !nativeHtmlViews()) ? page : null;
  // A native view sits over everything Rune draws, and glass (the top bar, the composer) doesn't
  // cut it out: the page hides while the tile runs under either, and the tile's fill shows there.
  const safeTop = usePhoneSafeTop();
  const composerTop = useComposerAreaTop();
  const tileRect = useRef<Layout | null>(null);
  const [pageClear, setPageClear] = useState(false);
  const clearOf = useCallback(
    (rect: Layout | null) => !!rect && rect.y >= safeTop + PHONE_TOPBAR_H && rect.y + rect.h <= (composerTop ?? window.innerHeight),
    [safeTop, composerTop],
  );
  const onTileLayout = useCallback(
    (rect: Layout) => {
      tileRect.current = rect;
      const clear = clearOf(rect);
      setPageClear((was) => (was === clear ? was : clear));
    },
    [clearOf],
  );
  useEffect(() => setPageClear(clearOf(tileRect.current)), [clearOf]);
  const [pageLoaded, setPageLoaded] = useState(false);
  const [pageArmed, setPageArmed] = useState(false);
  useEffect(() => {
    setPageLoaded(false);
    setPageArmed(false);
  }, [phonePage?.html, phonePage?.game, filePath, tk.dark, Boolean(phonePage)]);
  useEffect(() => {
    if (!phonePage || pageArmed || !pageLoaded || !pageClear) return;
    const timer = setTimeout(() => setPageArmed(true), PAGE_ARM_MS);
    return () => clearTimeout(timer);
  }, [phonePage, pageArmed, pageLoaded, pageClear]);
  const inset = still && typeof still === "object" && still.t === "Rune" ? 0 : DESIGN_PAD;
  const onPageLoaded = useCallback(() => setPageLoaded(true), []);
  return (
    <col w={VIEW_TILE_W} gap={5}>
      <box w="full" h={MEDIA_TILE_HEIGHT} radius={radius.lg} clip={radius.lg} fill={tk.c.background} {...(phonePage ? { border: tk.c.panelSurfaceBorder, onLayout: onTileLayout } : {})}>
        {rune && onScreen ? (
          <col absolute={{ left: 0, top: 0 }} w={DESIGN_W} h={DESIGN_H} scale={SCALE} origin={[0, 0]} inert>
            <RunePageFrame id={`${scope}-page`} filePath={filePath} snapshot={rune} theme={theme} title={title} still />
          </col>
        ) : phonePage ? (
          <col absolute={PAGE_IN_BORDER} inert hidden={!pageClear} motion={PAGE_SHOW}>
            <HtmlViewFrame id={`${scope}-page`} filePath={filePath} snapshot={phonePage} kind={phonePage.kind} theme={theme} still layoutWidth={DESIGN_W} radius={radius.lg - 1} onLoaded={onPageLoaded} openDrive={ownViewDriveOpener(filePath)} />
          </col>
        ) : page && onScreen && page.game === undefined && nativeHtmlViews() ? (
          <col absolute={{ left: 0, top: 0 }} w={DESIGN_W} h={DESIGN_H} scale={SCALE} origin={[0, 0]} inert>
            <HtmlViewFrame id={`${scope}-page`} filePath={filePath} snapshot={page} theme={theme} still openDrive={ownViewDriveOpener(filePath)} />
          </col>
        ) : still ? (
          <box absolute={TILE_FILL} clip={radius.lg} cache={settled} inert>
            <col absolute={{ left: 0, top: 0 }} w={DESIGN_W} h={DESIGN_H} pad={inset} scale={SCALE} origin={[0, 0]} inert enter={{ opacity: 0, dur: 0.2, bounce: 0 }}>
              <ViewRoot mediaFile={filePath} tree={still} dispatch={NOOP} scope={scope} maxHeight={DESIGN_H - inset * 2} front={false} mode={STILL} openDrive={ownViewDriveOpener(filePath)} />
            </col>
          </box>
        ) : (
          <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center>
            <Icon icon={withStroke(Icons.stella.AppWindowMac, 1.6)} size={22} color={failed ? tk.c.textMuted : tk.c.border} />
          </box>
        )}
        {phonePage && !pageArmed ? null : <box
          absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
          role="button"
          focusable
          label={title ? t("shell.display.viewKit.openTitle", { title }) : t("common.open")}
          title={title}
          cursor="pointer"
          hoverFill={hover.hover}
          focusRing={{ color: tk.c.ring, width: 2, offset: -2 }}
          onPress={open}
        />}
        {phonePage ? null : <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.lg} border={tk.c.panelSurfaceBorder} inert />}
      </box>
      <text size={fontSize.xs} lineHeight={fontSize.xs * 1.3} color={tk.c.mutedForeground} nowrap truncate>
        {title}
      </text>
    </col>
  );
});
