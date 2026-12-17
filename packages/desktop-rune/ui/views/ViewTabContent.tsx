import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { viewPreviewKey } from "@stella/views/history";
import type { ViewDispatchOptions, ViewRelease, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { showToast, useRetainedSurfaceActive, useSurfaceCovered } from "../kit";
import { alpha, useTokens } from "../theme";
import { PreviewProblem } from "../shell/display/preview-states";
import { ViewHistoryButton, ViewPreviewBar, useViewHistory } from "./ViewHistory";
import { useRegisterViewerShare } from "../shell/workspace-stage/viewer-share";
import { ViewShareBar } from "../shell/display/canvas-tab/CanvasShareBar";
import { useCanvasShare } from "@/features/canvas-share/canvas-share-context";
import { ViewRoot } from "./ViewRenderer";
import { HtmlViewFrame, isFramePage, phonePlatform } from "./HtmlViewFrame";
import { RunePageFrame } from "./RunePageFrame";
import { onPhone, phoneViewerKeyboardPad, usePhoneFieldIn, useViewerInsets } from "../shell/phone";
import { ViewFailed, ViewStoppedNote, viewStopped } from "./ViewProblemNote";
import { ownViewDriveOpener } from "./view-drive-access";
import { flushViewScreen, noteViewScreen } from "./ViewPreviewCard";
import { useViewFront } from "./view-front";
import { ViewHelperAwayNote, useHelperAway } from "./ViewHelperAway";

/**
 * A height-only change of the view's room (the keyboard sliding, the frame riding it) reaches the
 * program once it has held this long: the keyboard's frames move the host's own pad at the display's
 * rate, the program hears only where it settled. A new width (a turn, a split) goes at once.
 */
const VIEWPORT_HEIGHT_QUIET_MS = 120;

export { isViewFile } from "./view-file";

export function ViewTabContent({ filePath, shareable = true }: { filePath: string; shareable?: boolean }) {
  return <ViewSurface filePath={filePath} shareable={shareable} />;
}

function ViewSurface({ filePath, shareable = true }: { filePath: string; shareable?: boolean }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views;
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: phonePlatform() ?? "desktop" as const }), [tk]);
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
    // Out of sight, its chat card gets the screen it was left at now rather than after the wait.
    if (!liveShown) flushViewScreen(filePath);
  }, [liveShown, shown, filePath]);
  useEffect(() => () => flushViewScreen(filePath), [filePath]);
  // Only the surface in front moves the view's List windows (view-front.ts).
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

  const dispatch = useCallback((handler: number, value?: unknown, opts?: ViewDispatchOptions) => views?.dispatch(target, handler, value, opts), [views, target]);
  // The room the program lays out for: the latest size seen, and the last one it was told.
  const room = useRef<{ latest: [number, number] | null; sent: [number, number] | null; timer: ReturnType<typeof setTimeout> | null }>({ latest: null, sent: null, timer: null });
  const sendRoom = useCallback(() => {
    const r = room.current;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    if (!r.latest || (r.sent && r.sent[0] === r.latest[0] && r.sent[1] === r.latest[1])) return;
    r.sent = r.latest;
    views?.viewport(target, r.latest[0], r.latest[1]);
  }, [views, target]);
  const onSize = useCallback(
    (w: number, h: number) => {
      const r = room.current;
      const next: [number, number] = [Math.round(w), Math.round(h)];
      if (next[0] <= 0 || next[1] <= 0) return;
      r.latest = next;
      // The first size and a new width go at once; a new height only once it holds still.
      if (!r.sent || r.sent[0] !== next[0]) return sendRoom();
      if (r.timer) clearTimeout(r.timer);
      r.timer = r.sent[1] === next[1] ? null : setTimeout(sendRoom, VIEWPORT_HEIGHT_QUIET_MS);
    },
    [sendRoom],
  );
  // Another run on screen (a version previewed, or back to the live one) hears the room at once.
  useEffect(() => {
    room.current.sent = null;
    sendRoom();
    const r = room.current;
    return () => {
      if (r.timer) clearTimeout(r.timer);
      r.timer = null;
    };
  }, [sendRoom]);
  // The phone's full-bleed viewer holds Share, Shared links, Undo and History in its title pill's
  // menu, so the view gets no actions row of its own there, and keeps clear of the status bar and
  // the viewer's bottom chrome.
  const phone = onPhone();
  const insets = useViewerInsets();
  const subscribeCanvas = useCallback(
    (canvasId: number, listener: (commands: unknown) => boolean) => views?.subscribeCanvas?.(target, canvasId, listener) ?? (() => undefined),
    [views, target],
  );
  // No `bindCanvas` here: the 1.2.0 phone engine has no direct Rust canvas, so views keep drawing canvases through `subscribeCanvas`.
  const canvasShare = useCanvasShare();
  const canShare = shareable && canvasShare !== null;
  const shareTarget = useMemo(() => (!shareable ? null : { kind: "view" as const, filePath }), [shareable, filePath]);
  const inViewer = useRegisterViewerShare(shareTarget);
  const scope = useMemo(() => `view-${filePath.replace(/[^\w-]/gu, "_").slice(-60)}`, [filePath]);
  // On the phone, while one of this view's own fields has the keyboard (its ids start with the
  // scope followed by a dot, including a native page), the frame ends above the viewer's bottom chrome as it rides the keyboard up,
  // so the field can be scrolled into view over it. It keeps that until another field takes the
  // keyboard (the chat's composer), so the frame settles back with the keyboard as it goes down.
  // Only whether the focused field is this view's (and has the keyboard) re-renders it: focus and
  // the keyboard moving among other screens' fields don't.
  const fieldIn = usePhoneFieldIn(scope);
  const keyboardHere = useRef(false);
  if (phone && fieldIn !== "none") keyboardHere.current = fieldIn !== "other";
  // A WebView's page hides while anything is drawn over it (native.rs check_covers), the viewer's controls riding any
  // keyboard up included, so its frame always ends above them: the composer's keyboard too.
  const [webPage, setWebPage] = useState(false);
  // Over the keyboard the scroll's end is where the field sits, so the bottom feather would wash it out.
  const typingHere = fieldIn === "typing" && keyboardHere.current;
  const keyboardPad = useMemo(() => phoneViewerKeyboardPad(insets), [insets]);
  const topFeather = useMemo(
    () => ({ angle: 180, stops: [[0, tk.c.background], [1, alpha(tk.c.background, 0)]] as [number, string][] }),
    [tk.c.background],
  );
  const bottomFeather = useMemo(
    () => ({ angle: 0, stops: [[0, tk.c.background], [1, alpha(tk.c.background, 0)]] as [number, string][] }),
    [tk.c.background],
  );
  const helperAway = useHelperAway(filePath);

  if (!views) return <PreviewProblem error={t("shell.display.preview.unavailable")} />;
  const snapshot = preview ? (previewed?.id === preview.id ? previewed.snapshot : null) : live;
  const problem = snapshot?.problem ?? null;
  const title = preview?.title ?? versions.at(-1)?.title ?? "";
  // On the phone, a previewed version's Back and Restore sit at the bottom, just over the viewer's
  // controls where History was chosen, so the top stays clear like every other screen.
  const bar = preview ? <ViewPreviewBar filePath={filePath} title={title} version={preview} snapshot={snapshot} scope={scope} edge={phone ? "bottom" : "top"} /> : null;
  const frame = (body: ReactNode) => (
    <col grow={1} minH={0} w="full" fill={tk.c.background} onHover={phone ? undefined : onHover} pt={insets.top} pb={insets.bottom} keyboard={keyboardHere.current || (phone && webPage) ? keyboardPad : undefined}>
      {phone ? null : (bar ?? (shareable && !inViewer && (versions.length > 1 || canShare) ? <ViewPanelActions filePath={filePath} scope={scope} /> : null))}
      {helperAway ? <ViewHelperAwayNote id={`${scope}-helper-away`} message={helperAway} /> : null}
      {body}
      {phone ? bar : null}
    </col>
  );
  if (snapshot?.rune) {
    return frame(<RunePageFrame key={target} id={`${scope}.page`} filePath={target} snapshot={snapshot} theme={theme} title={title} active={shown} />);
  }
  if (isFramePage(snapshot)) {
    return frame(
      <col id={`${scope}-tab`} grow={1} minH={0} fill={tk.c.background} w="full">
        <HtmlViewFrame ownAudio={!preview} onWebView={setWebPage} key={target} id={`${scope}-page`} filePath={target} snapshot={snapshot} active={shown} kind={snapshot.kind} theme={theme} title={title || undefined} openDrive={ownViewDriveOpener(filePath)} />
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
  const rune = typeof snapshot.tree === "object" && snapshot.tree.t === "Rune";
  const keys = snapshot.keys.length ? { focusable: true, autoFocus: true, keys: [...snapshot.keys], onKey: (e: { chord: string }) => views.key(target, e.chord) } : {};
  return frame(
    <col id={`${scope}-tab`} grow={1} minH={0} fill={tk.c.background} w="full" {...keys}>
      <col grow={1} minH={0} w="full" pad={rune ? 0 : 20}>
        {/* Solid background lets edge gradients replace scroller `scrollFade` with zero offscreen `Rgba16Float` layer passes while scrolling. */}
        <ViewRoot mediaFile={preview ? undefined : filePath} tree={snapshot.tree} dispatch={dispatch} scope={scope} onSize={onSize} front={front} subscribeCanvas={subscribeCanvas} scrollFade={false} openDrive={ownViewDriveOpener(filePath)} />
        {rune ? null : <box absolute={{ left: 20, top: 20, right: 20 }} h={20} gradient={topFeather} inert />}
        {rune || typingHere ? null : <box absolute={{ left: 20, bottom: 20, right: 20 }} h={40} gradient={bottomFeather} inert />}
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
