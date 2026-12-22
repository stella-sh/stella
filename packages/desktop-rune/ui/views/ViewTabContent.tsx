import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { viewPreviewKey } from "@stella/views/history";
import type { ViewRelease, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { showToast, useRetainedSurfaceActive, useSurfaceCovered } from "../kit";
import { useTokens } from "../theme";
import { PreviewProblem } from "../shell/display/preview-states";
import { ViewHistoryButton, ViewPreviewBar, useViewHistory } from "./ViewHistory";
import { useRegisterViewerShare } from "../shell/workspace-stage/viewer-share";
import { useViewId, ViewShareBar } from "../shell/display/canvas-tab/CanvasShareBar";
import { OwnerTogetherBar } from "./OwnerTogetherBar";
import { useCanvasShare } from "@/features/canvas-share/canvas-share-context";
import { RunePageFrame } from "./RunePageFrame";
import { ViewRoot } from "./ViewRenderer";
import { htmlViewBundle, type HtmlViewBundle } from "@stella/views/html-view";
import { stellaHostKind } from "@/platform/capabilities";
import { HtmlBundleFrame } from "./HtmlBundleFrame";
import { HtmlViewFrame, isScriptedPage } from "./HtmlViewFrame";
import { ViewFailed, ViewStoppedNote, viewStopped } from "./ViewProblemNote";
import { prefetchIndexedView } from "../apps/open-indexed-view";
import { ownViewDrive, useIndexedViewAlias, useIndexedViewEntry, useOwnViewDriveOpener } from "./view-drive-access";
import { ViewOpenSurface } from "./ViewOpenSurface";
import { noteViewScreen } from "./ViewPreviewCard";
import { useViewFront } from "./view-front";
import { ViewHelperAwayNote, useHelperAway } from "./ViewHelperAway";

export { isViewFile } from "./view-file";

type ViewTabProps = { filePath: string; title?: string; shareable?: boolean };

export function ViewTabContent(props: ViewTabProps) {
  return <IndexedViewSurface {...props} />;
}

function IndexedViewSurface({ filePath, title, shareable }: ViewTabProps) {
  const alias = useIndexedViewAlias(filePath);
  const path = alias?.filePath ?? filePath;
  const entry = useIndexedViewEntry(path);
  useEffect(() => {
    const target = entry ?? alias;
    if (target) prefetchIndexedView(target);
  }, [alias, entry?.id, entry?.version, entry?.updatedAt]);
  return <ViewSurface key={path} filePath={path} title={title} shareable={shareable} />;
}

function ViewSurface({ filePath, title: tabTitle, shareable = true }: ViewTabProps) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views;
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const }), [tk]);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [live, setLive] = useState<ViewSnapshot | null>(() => views?.snapshot(filePath) ?? null);
  const { versions, preview } = useViewHistory(filePath);
  const [previewed, setPreviewed] = useState<{ id: string; snapshot: ViewSnapshot } | null>(null);
  const target = preview ? viewPreviewKey(filePath, preview.id) : filePath;

  const active = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const shown = active && !covered;
  const liveShown = shown && !preview;
  const shownRef = useRef({ live: liveShown, preview: shown });
  shownRef.current = { live: liveShown, preview: shown };
  const liveHold = useRef<ViewRelease | null>(null);
  const previewHold = useRef<ViewRelease | null>(null);
  useEffect(() => {
    if (!views) return;
    const hold = views.subscribe(filePath, themeRef.current, (snapshot) => {
      setLive(snapshot);
      if (snapshot.tree) noteViewScreen(filePath, themeRef.current.dark, snapshot.tree, snapshot.sourceHash);
    }, { app: true, shown: shownRef.current.live });
    if (!shownRef.current.live) hold.setShown?.(false);
    liveHold.current = hold;
    return () => {
      liveHold.current = null;
      hold();
    };
  }, [views, filePath]);
  useEffect(() => {
    if (!views || !preview) return;
    const id = preview.id;
    const hold = views.subscribePreview(filePath, id, themeRef.current, (snapshot) => setPreviewed({ id, snapshot }));
    if (!shownRef.current.preview) hold.setShown?.(false);
    previewHold.current = hold;
    return () => {
      previewHold.current = null;
      hold();
    };
  }, [views, filePath, preview]);
  useEffect(() => {
    liveHold.current?.setShown?.(liveShown);
    previewHold.current?.setShown?.(shown);
  }, [liveShown, shown]);
  const { front, point } = useViewFront(target, true, preview ? shown : liveShown);
  const onHover = useCallback(
    (inside: boolean) => {
      if (inside) point();
    },
    [point],
  );
  useEffect(() => {
    views?.theme(target, theme);
  }, [views, target, theme]);
  useEffect(
    () =>
      views?.onNotice?.((notice) => {
        if (notice.filePath === filePath && notice.kind === "copied") showToast({ title: t("app.chat.messageActions.copied"), variant: "success" });
      }),
    [views, filePath, t],
  );

  const dispatch = useCallback((handler: number, value?: unknown) => views?.dispatch(target, handler, value), [views, target]);
  const onSize = useCallback((w: number, h: number) => views?.viewport(target, Math.round(w), Math.round(h)), [views, target]);
  const subscribeCanvas = useCallback(
    (canvasId: number, listener: (commands: unknown) => boolean) => views?.subscribeCanvas?.(target, canvasId, listener) ?? (() => undefined),
    [views, target],
  );
  const bindCanvas = useCallback(
    (canvasId: number, binding: { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean } | null) =>
      views?.bindCanvas?.(target, canvasId, binding) ?? (() => undefined),
    [views, target],
  );
  const canShare = shareable && useCanvasShare() !== null;
  const shareTarget = useMemo(() => (!shareable ? null : { kind: "view" as const, filePath }), [shareable, filePath]);
  const inViewer = useRegisterViewerShare(shareTarget);
  const scope = useMemo(() => `view-${filePath.replace(/[^\w-]/gu, "_").slice(-60)}`, [filePath]);
  const helperAway = useHelperAway(filePath);
  const openDrive = useOwnViewDriveOpener(filePath);
  const viewId = useViewId(filePath);
  const indexed = useIndexedViewEntry(filePath);
  const [readyPage, setReadyPage] = useState<string | null>(null);

  if (!views) return <PreviewProblem error={t("shell.display.preview.unavailable")} />;
  const snapshot = preview ? (previewed?.id === preview.id ? previewed.snapshot : null) : live;
  const problem = snapshot?.problem ?? null;
  const title = preview?.title ?? versions.at(-1)?.title ?? tabTitle ?? indexed?.title ?? "";
  const bar = preview ? <ViewPreviewBar filePath={filePath} title={title} version={preview} snapshot={snapshot} scope={scope} /> : null;
  // Only the owner's current desktop tab can replace the small cover. Cards, history,
  // tool shots and shares render the cover (a native or portable Rune page for games).
  const desktop = !preview && stellaHostKind() === "desktop";
  const scripted = isScriptedPage(snapshot);
  const gameBundle = (desktop && snapshot?.runeGameBundle) || null;
  const bundle = gameBundle ?? (desktop && scripted && snapshot.html ? htmlViewBundle(snapshot.html) : null);
  const isRuneGame = gameBundle !== null || snapshot?.game !== undefined;
  const isGameSurface = isRuneGame || bundle !== null;
  // One key per page that has to paint before there is anything to see; `null` while there is no page yet.
  const page = bundle
    ? `${target}:${bundle.path}:${bundle.sha256}`
    : scripted && snapshot.game !== undefined
      ? `${target}:game:${snapshot.sourceHash}`
      : snapshot?.rune && !snapshot.tree
        ? `${target}:rune:${snapshot.sourceHash}`
        : scripted
          ? target
          : null;
  const pageReady = (ready: boolean) => setReadyPage((prev) => (ready ? page : prev === page ? null : prev));
  const onShown = () => pageReady(true);
  const opened = page === null ? Boolean(snapshot?.tree || problem) : readyPage === page;
  const bundled = (cover: ReactNode, bundle: HtmlViewBundle, coverReady: boolean) => (
    <HtmlBundleFrame key={page} filePath={filePath} id={`${scope}-bundle`} bundle={bundle} game={gameBundle !== null}
      cover={cover} coverReady={coverReady} title={title || undefined} drive={ownViewDrive(filePath)} onReady={pageReady} />
  );
  const frame = (body: ReactNode) => (
    <col grow={1} minH={0} w="full" fill={tk.c.background} onHover={onHover} enter="none">
      {bar ?? (shareable && !inViewer && (versions.length > 1 || canShare) ? <ViewPanelActions filePath={filePath} scope={scope} /> : null)}
      {canShare && !preview && shown ? <OwnerTogetherBar id={`${scope}-together`} viewId={viewId} /> : null}
      {helperAway ? <ViewHelperAwayNote id={`${scope}-helper-away`} message={helperAway} /> : null}
      <col grow={1} minH={0} w="full">
        {gameBundle ? bundled(body, gameBundle, Boolean((snapshot?.tree && !snapshot.measuring) || snapshot?.rune)) : body}
        <ViewOpenSurface
          id={`${scope}-opening`}
          variant={isGameSurface ? "game" : (snapshot?.kind ?? indexed?.kind ?? "view")}
          title={title || undefined}
          ready={opened}
          immediate={isGameSurface}
        />
      </col>
    </col>
  );
  if (snapshot?.rune && !snapshot.tree) {
    return frame(<RunePageFrame key={target} id={`${scope}-page`} filePath={target} snapshot={snapshot} theme={theme} title={title} active={shown} onShown={onShown} onError={onShown} />);
  }
  if (scripted) {
    const cover = <HtmlViewFrame key={snapshot.game === undefined ? target : `${target}:game:${snapshot.sourceHash}`} id={`${scope}-page`} filePath={target} snapshot={snapshot} theme={theme} title={title || undefined} active={shown} drive={ownViewDrive(filePath)} onShown={onShown} />;
    return frame(
      <col id={`${scope}-tab`} grow={1} minH={0} fill={tk.c.background} w="full">
        {bundle ? bundled(cover, bundle, false) : cover}
      </col>,
    );
  }
  if (!snapshot?.tree) {
    if (problem) {
      return frame(
        <col grow={1} center pad={24} gap={12} title={filePath}>
          <ViewFailed onRetry={() => views.restart(target)} />
        </col>,
      );
    }
    return frame(<col grow={1} />);
  }
  const keys = snapshot.keys.length ? { focusable: true, autoFocus: true, keys: [...snapshot.keys], onKey: (e: { chord: string }) => views.key(target, e.chord) } : {};
  return frame(
    <col id={`${scope}-tab`} grow={1} minH={0} fill={tk.c.background} w="full" {...keys}>
      <col grow={1} minH={0} w="full" pad={typeof snapshot.tree === "object" && snapshot.tree.t === "Rune" ? 0 : 20}>
        <ViewRoot mediaFile={preview ? undefined : filePath} tree={snapshot.tree} dispatch={dispatch} scope={scope} onSize={onSize} front={front} subscribeCanvas={subscribeCanvas} bindCanvas={bindCanvas} openDrive={openDrive} />
      </col>
      {viewStopped(snapshot) ? <ViewStoppedNote id={`${scope}-stopped`} onRetry={() => views.restart(target)} /> : null}
    </col>,
  );
}

const ViewPanelActions = memo(function ViewPanelActions({ filePath, scope }: { filePath: string; scope: string }) {
  return (
    <row id={`${scope}-actions`} shrink={false} w="full" align="center" justify="end" gap={4} px={8} pt={6}>
      <ViewHistoryButton filePath={filePath} scope={scope} />
      <ViewShareBar filePath={filePath} />
    </row>
  );
});
