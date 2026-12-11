import { Component, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { ActivityIndicator, Alert, Modal, Platform, Pressable, Share, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { EVIDENCE_TILE_HEIGHT, EVIDENCE_TILE_WIDTH } from "@stella/contracts/chat-evidence";
import type { IndexedViewSource } from "@stella/contracts/backend/view-index";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ViewChild, ViewTheme } from "@stella/views/protocol";
import type { ViewSession, ViewSnapshot } from "@stella/views/session";
import { Text } from "../components/Text";
import { useT } from "../i18n";
import { getBackendClient } from "../lib/backend";
import { notifyError, notifySuccess, selectionTick, tapLight } from "../lib/haptics";
import { useViewShare } from "../lib/use-view-share";
import { isComputerView, watchComputerView } from "../lib/p2p/computer-views";
import { fonts } from "../theme/fonts";
import { useColors, useTheme } from "../theme/theme-context";
import type { Colors } from "../theme/colors";
import { NativeKeyCapture, viewsAvailable } from "./native-vm";
import { chordTable } from "./view-keys";
import { closeAppView, closeViewFullScreen, conversationViewId, openViewFullScreen, useAppView, useAppViewSession, useBuiltInViewSession, useFullScreenView, useNewestView, useViewHistory, useViewSession, type AppViewRef } from "./view-host";
import { HeaderButton, ViewPreviewBar, ViewUndoButton, ViewVersionList } from "./ViewHistory";
import { ViewIcon } from "./ViewIcon";
import { ViewRoot } from "./ViewRenderer";
import { ViewScrollArea } from "./view-scroll";
import { mix } from "./view-style";
import { rememberedHeight, rememberedTree, rememberHeight, rememberTree } from "./inline-view-memory";

const CARD_PAD = 16;

function useViewTheme(): ViewTheme {
  const colors = useColors();
  const { isDark } = useTheme();
  return useMemo(() => ({ dark: isDark, accent: colors.accent, platform: Platform.OS === "android" ? "android" : "ios" }), [isDark, colors.accent]);
}

function ProblemStrip({ message, onRestart, colors }: { message: string; onRestart: () => void; colors: Colors }) {
  const t = useT();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: mix(colors.danger, 8, colors.background), borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: mix(colors.danger, 30, colors.background) }} accessibilityRole="alert">
      <Text style={{ flex: 1, fontFamily: fonts.mono.regular, fontSize: 12, lineHeight: 18, color: colors.text }} numberOfLines={6} selectable>
        {message}
      </Text>
      <Pressable onPress={onRestart} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("common.tryAgain")} style={{ padding: 2 }}>
        <ViewIcon name="rotate-ccw" size={16} color={colors.textMuted} />
      </Pressable>
    </View>
  );
}

function FirstProblem({ message, onRestart, colors }: { message: string; onRestart: () => void; colors: Colors }) {
  const t = useT();
  return (
    <View style={{ padding: 20, gap: 12, alignItems: "flex-start" }}>
      <Text style={{ fontFamily: fonts.mono.regular, fontSize: 12, lineHeight: 18, color: colors.text }} selectable numberOfLines={10}>
        {message}
      </Text>
      <Pressable onPress={onRestart} accessibilityRole="button" style={({ pressed }) => ({ paddingHorizontal: 14, height: 34, borderRadius: 17, justifyContent: "center", backgroundColor: mix(colors.text, pressed ? 12 : 7, colors.background) })}>
        <Text style={{ fontFamily: fonts.sans.semiBold, fontSize: 14, color: colors.text }}>{t("common.tryAgain")}</Text>
      </Pressable>
    </View>
  );
}

type DrawBoundaryState = { error: Error | null; tree: unknown };

/**
 * A tree the phone can't draw (a prop shape no component expected) fails inside its own card
 * or screen, with a retry, instead of taking the chat down. The next tree the view sends draws again.
 */
class ViewDrawBoundary extends Component<{ tree: unknown; colors: Colors; children: ReactNode }, DrawBoundaryState> {
  state: DrawBoundaryState = { error: null, tree: this.props.tree };

  static getDerivedStateFromError(error: Error): Partial<DrawBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(props: { tree: unknown }, state: DrawBoundaryState): Partial<DrawBoundaryState> | null {
    return props.tree === state.tree ? null : { error: null, tree: props.tree };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.warn("[views] couldn't draw a view:", error, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.error) return <FirstProblem message={this.state.error.message} onRestart={() => this.setState({ error: null })} colors={this.props.colors} />;
    return this.props.children;
  }
}

/** Draws a running view's latest tree, keeping it with an error strip when the program fails. */
function ViewBody({ session, snapshot, colors, dark, onArea }: { session: ViewSession | null; snapshot: ViewSnapshot | null; colors: Colors; dark: boolean; onArea: (w: number, h: number) => void }) {
  const dispatch = useCallback((handler: number, value?: unknown) => session?.dispatch(handler, value), [session]);
  const restart = useCallback(() => void session?.restart(), [session]);
  const problem = snapshot?.problem ?? null;
  if (!snapshot?.tree) {
    if (problem) return <FirstProblem message={problem.message} onRestart={restart} colors={colors} />;
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator color={colors.textMuted} />
      </View>
    );
  }
  const layout = (e: LayoutChangeEvent) => onArea(e.nativeEvent.layout.width, e.nativeEvent.layout.height);
  return (
    <KeyChords session={session} keys={snapshot.keys} autoFocus fill>
      <ViewScrollArea
        style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1 }}
        contentStyle={{ padding: CARD_PAD, flexGrow: 1 }}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        onLayout={layout}
      >
        <ViewDrawBoundary tree={snapshot.tree} colors={colors}>
          <ViewRoot tree={snapshot.tree} dispatch={dispatch} colors={colors} dark={dark} />
        </ViewDrawBoundary>
      </ViewScrollArea>
      {problem ? <ProblemStrip message={problem.message} onRestart={restart} colors={colors} /> : null}
    </KeyChords>
  );
}

/** The view's `useKey` chords from a hardware keyboard while the view has focus (a press gives it focus; full screen takes it at once). */
function KeyChords({ session, keys, autoFocus, fill, children }: { session: ViewSession | null; keys: readonly string[]; autoFocus: boolean; fill: boolean; children: ReactNode }) {
  const table = useMemo(() => chordTable(keys), [keys]);
  const chords = useMemo(() => [...table.keys()], [table]);
  const onChord = useCallback((event: { nativeEvent: { chord: string } }) => {
    const chord = table.get(event.nativeEvent.chord);
    if (chord) session?.key(chord);
  }, [session, table]);
  if (!NativeKeyCapture) return <View style={fill ? { flex: 1 } : undefined}>{children}</View>;
  return (
    <NativeKeyCapture chords={chords} autoFocus={autoFocus && chords.length > 0} onChord={onChord} style={fill ? { flex: 1 } : undefined}>
      {children}
    </NativeKeyCapture>
  );
}

// ------------------------------------------------------------------ chat card

/** The tile is a page tile's size, so it sits in the reply's media row like one. */
export const VIEW_TILE_W = EVIDENCE_TILE_WIDTH.page;
const VIEW_TILE_H = EVIDENCE_TILE_HEIGHT;
/** The still is a 400-wide card's first screen, at 16pt padding, scaled to the tile. */
const STILL_W = 400;
const STILL_H = (STILL_W * VIEW_TILE_H) / VIEW_TILE_W;
const STILL_SCALE = VIEW_TILE_W / STILL_W;
/** After a run's first tree, how long its later trees (data arriving, a first animation) still count. */
const STILL_SETTLE_MS = 900;
const STILLS_MAX = 48;
const NOOP = () => undefined;

/** Each view's still by version and theme: a card that scrolls back in draws it without a run. */
const stills = new Map<string, ViewChild>();
function keepStill(key: string, tree: ViewChild): void {
  stills.delete(key);
  stills.set(key, tree);
  if (stills.size > STILLS_MAX) stills.delete(stills.keys().next().value!);
}

/**
 * Runs the view only until its first screen settles, handing its trees up; the card then unmounts
 * it and the run goes (after the host's keep-alive, which also makes opening it right after instant).
 */
function StillRun({ file, theme, onTree, onDone, onProblem }: { file: string; theme: ViewTheme; onTree: (tree: ViewChild) => void; onDone: () => void; onProblem: () => void }) {
  const { session, snapshot } = useViewSession(file, theme);
  const open = useFullScreenView();
  useEffect(() => {
    // A full screen already showing this view keeps its own room.
    if (session && open !== file) session.setViewport(STILL_W - CARD_PAD * 2, STILL_H - CARD_PAD * 2);
  }, [session, open, file]);
  const tree = snapshot?.tree ?? null;
  const problem = Boolean(snapshot?.problem) && !tree;
  useEffect(() => {
    if (problem) onProblem();
  }, [problem, onProblem]);
  useEffect(() => {
    if (tree) onTree(tree as ViewChild);
  }, [tree, onTree]);
  // The settle window starts at the first tree; later trees inside it replace the still.
  const started = tree !== null;
  useEffect(() => {
    if (!started) return;
    const timer = setTimeout(onDone, STILL_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [started, onDone]);
  return null;
}

/**
 * A `view` tool View as a tile in its reply's media row, the size of the images and pages beside
 * it: a still of the view's first screen with its title under it, opening the whole view full
 * screen. The still is the view's own tree laid out at a narrow card's size and scaled down, so a
 * chat full of views costs what a chat full of pictures does. Views written inside a reply
 * (```view blocks, InlineViewBody) stay live.
 */
export function ViewPreviewCard({ file, title }: { file: string; title: string }) {
  const colors = useColors();
  const theme = useViewTheme();
  const ref = useNewestView(file);
  const key = `${file}\n${ref?.createdAt ?? 0}\n${theme.dark ? "dark" : "light"}`;
  const [shown, setShown] = useState<{ key: string; tree: ViewChild | null; done: boolean; failed: boolean }>(() => ({ key, tree: stills.get(key) ?? null, done: stills.has(key), failed: false }));
  const state = shown.key === key ? shown : { key, tree: stills.get(key) ?? null, done: stills.has(key), failed: false };
  if (state !== shown) setShown(state);
  const last = useRef<ViewChild | null>(null);
  const onTree = useCallback(
    (tree: ViewChild) => {
      last.current = tree;
      setShown((prior) => (prior.key === key ? { ...prior, tree } : prior));
    },
    [key],
  );
  const onDone = useCallback(() => {
    if (last.current) keepStill(key, last.current);
    setShown((prior) => (prior.key === key ? { ...prior, done: true } : prior));
  }, [key]);
  const onProblem = useCallback(() => setShown((prior) => (prior.key === key ? { ...prior, failed: true, done: true } : prior)), [key]);
  return (
    <Pressable
      onPress={() => {
        selectionTick();
        openViewFullScreen(file);
      }}
      accessibilityRole="button"
      accessibilityLabel={`Open ${title}`}
      style={{ width: VIEW_TILE_W }}
    >
      {({ pressed }) => (
        <>
          {state.done ? null : <StillRun file={file} theme={theme} onTree={onTree} onDone={onDone} onProblem={onProblem} />}
          <View style={{ width: VIEW_TILE_W, height: VIEW_TILE_H, borderRadius: 14, overflow: "hidden", backgroundColor: colors.background, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.borderWeak }}>
            {state.tree ? (
              <View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, width: STILL_W, height: STILL_H, padding: CARD_PAD, overflow: "hidden", transformOrigin: "top left", transform: [{ scale: STILL_SCALE }] }}>
                <ViewDrawBoundary tree={state.tree} colors={colors}>
                  <ViewRoot tree={state.tree} dispatch={NOOP} colors={colors} dark={theme.dark} modals={false} />
                </ViewDrawBoundary>
              </View>
            ) : (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                <ViewIcon name="app-window-mac" size={22} color={state.failed ? colors.textMuted : colors.border} />
              </View>
            )}
            {pressed ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: mix(colors.text, 6, "transparent") }]} /> : null}
          </View>
          <Text style={{ marginTop: 5, fontFamily: fonts.sans.regular, fontSize: 11, letterSpacing: -0.1, color: colors.textMuted }} numberOfLines={1}>
            {title}
          </Text>
        </>
      )}
    </Pressable>
  );
}

/** An older reply's view: a chip that opens the view's newest version full screen. */
export function ViewChip({ file, title }: { file: string; title: string }) {
  const colors = useColors();
  const available = viewsAvailable();
  return (
    <Pressable
      disabled={!available}
      onPress={() => openViewFullScreen(file)}
      accessibilityRole="button"
      style={({ pressed }) => ({ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, height: 36, borderRadius: 18, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: pressed ? mix(colors.text, 6, colors.background) : colors.background })}
    >
      <ViewIcon name="layout-panel-top" size={15} color={colors.textMuted} />
      <Text style={{ fontFamily: fonts.sans.medium, fontSize: 14, color: colors.text, maxWidth: 240 }} numberOfLines={1}>
        {title}
      </Text>
    </Pressable>
  );
}

/** Share in a full-screen view's header: a public stella.sh link that runs the view in any browser. */
function ViewShareAction({ viewId, title }: { viewId: string | null; title: string }) {
  const t = useT();
  const colors = useColors();
  const share = useViewShare(viewId);
  if (!share) return null;
  const send = (url: string) => void Share.share(Platform.OS === "ios" ? { url, title } : { message: url, title }).catch(() => undefined);
  const publish = async () => {
    try {
      const url = await share.publish();
      notifySuccess();
      send(url);
    } catch (error) {
      notifyError();
      Alert.alert(t("mobile.views.shareFailed"), error instanceof Error ? error.message : undefined);
    }
  };
  const onPress = () => {
    tapLight();
    if (!share.isPublic || !share.link) {
      void publish();
      return;
    }
    const url = share.link.url;
    Alert.alert(t("mobile.views.publicLinkTitle"), url, [
      { text: t("mobile.views.shareLink"), onPress: () => send(url) },
      {
        text: t("mobile.views.makePrivate"),
        style: "destructive",
        onPress: () =>
          void share.makePrivate().catch((error: unknown) => {
            notifyError();
            Alert.alert(t("mobile.views.shareFailed"), error instanceof Error ? error.message : undefined);
          }),
      },
      { text: t("common.cancel"), style: "cancel" },
    ]);
  };
  return (
    <Pressable
      onPress={onPress}
      disabled={share.busy}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={t(share.isPublic ? "mobile.views.publicLinkTitle" : "mobile.views.share")}
      accessibilityState={{ busy: share.busy }}
      testID="view-share"
      style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? mix(colors.text, 8, colors.background) : "transparent" })}
    >
      {share.busy ? <ActivityIndicator size="small" color={colors.textMuted} /> : <ViewIcon name={share.isPublic ? "globe" : "share"} size={16} color={share.isPublic ? colors.accent : colors.textMuted} />}
    </Pressable>
  );
}

function FullScreenFrame({ title, onClose, actions, children }: { title: string; onClose: () => void; actions?: ReactNode; children: ReactNode }) {
  const t = useT();
  const colors = useColors();
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: Platform.OS === "ios" ? 8 : insets.top }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 20, paddingRight: 12, minHeight: 48 }}>
        <Text style={{ flex: 1, fontFamily: fonts.sans.semiBold, fontSize: 17, color: colors.text }} numberOfLines={1}>
          {title}
        </Text>
        {actions}
        <Pressable onPress={onClose} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("common.close")} style={({ pressed }) => ({ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: mix(colors.text, pressed ? 12 : 7, colors.background) })}>
          <ViewIcon name="x" size={16} color={colors.textMuted} />
        </Pressable>
      </View>
      <View style={{ flex: 1, paddingBottom: insets.bottom }}>{children}</View>
    </View>
  );
}

function FullScreenBody({ file, title, viewId }: { file: string; title: string; viewId: string | null }) {
  const t = useT();
  const colors = useColors();
  const theme = useViewTheme();
  const { session, snapshot } = useViewSession(file, theme);
  const { versions, preview } = useViewHistory(file);
  const [listing, setListing] = useState(false);
  const report = useCallback((w: number, h: number) => session?.setViewport(Math.round(w - CARD_PAD * 2), Math.round(h - CARD_PAD * 2)), [session]);
  const actions = (
    <>
      {listing ? null : <ViewUndoButton file={file} versions={versions} preview={preview} colors={colors} />}
      {versions.length > 1 ? <HeaderButton icon="clock" label={t("shell.display.viewHistory.title")} colors={colors} active={listing || preview !== null} onPress={() => setListing((on) => !on)} /> : null}
      <ViewShareAction viewId={viewId} title={title} />
    </>
  );
  return (
    <FullScreenFrame title={title} actions={actions} onClose={closeViewFullScreen}>
      {listing ? (
        <ViewVersionList file={file} versions={versions} preview={preview} colors={colors} onChosen={() => setListing(false)} />
      ) : (
        <>
          {preview ? <ViewPreviewBar file={file} title={title} version={preview} snapshot={snapshot} colors={colors} /> : null}
          <ViewBody session={session} snapshot={snapshot} colors={colors} dark={theme.dark} onArea={report} />
        </>
      )}
    </FullScreenFrame>
  );
}

/** The open view, full screen over the chat; mounted once beside the chat list. */
export function ViewFullScreenHost() {
  const file = useFullScreenView();
  const ref = useNewestView(file);
  const visible = file !== null && ref !== null;
  return (
    <Modal visible={visible} animationType="slide" presentationStyle={Platform.OS === "ios" ? "pageSheet" : "fullScreen"} onRequestClose={closeViewFullScreen}>
      {visible ? <FullScreenBody key={file} file={file} title={ref.title} viewId={conversationViewId(ref)} /> : null}
    </Modal>
  );
}


// ------------------------------------------------------------------ apps

const appViewRef = (view: IndexedViewSource): AppViewRef => ({
  id: view.id,
  conversationId: view.conversationId,
  filePath: view.filePath,
  slug: view.slug,
  title: view.title,
  source: view.source,
  ...(view.data !== undefined ? { data: view.data } : {}),
  createdAt: view.updatedAt,
  toolCallId: `app:${view.id}:${view.version}`,
});

/** The newest version of a view in the account's index, live: a newer one swaps in while it's open. */
function useIndexedView(id: string | null): { view: AppViewRef | null; missing: boolean } {
  const [state, setState] = useState<{ id: string | null; view: AppViewRef | null; missing: boolean }>({ id: null, view: null, missing: false });
  useEffect(() => {
    if (!id) return;
    const onValue = (value: IndexedViewSource | null) =>
      setState((prior) => ({ id, view: value ? (prior.id === id && prior.view?.source === value.source && prior.view?.createdAt === value.updatedAt ? prior.view : appViewRef(value)) : null, missing: !value }));
    const onError = () => setState((prior) => ({ ...prior, id, missing: prior.view === null }));
    try {
      // A paired computer's view comes from that computer's store, signed in here or not.
      return watchComputerView(id, onValue, onError) ?? getBackendClient().watch("viewIndex.get", { id }, onValue, onError);
    } catch {
      setState({ id, view: null, missing: true });
      return undefined;
    }
  }, [id]);
  return state.id === id ? { view: state.view, missing: state.missing } : { view: null, missing: false };
}

function AppViewBody({ view }: { view: AppViewRef }) {
  const colors = useColors();
  const theme = useViewTheme();
  const { session, snapshot } = useAppViewSession(view, theme);
  const report = useCallback((w: number, h: number) => session?.setViewport(Math.round(w - CARD_PAD * 2), Math.round(h - CARD_PAD * 2)), [session]);
  return <ViewBody session={session} snapshot={snapshot} colors={colors} dark={theme.dark} onArea={report} />;
}

/** A built-in Stella View bundled with the app (e.g. Meet Stella), rendered natively with zero WebView. */
export function BuiltInViewBody({ filePath, title, source }: { filePath: string; title: string; source: string }) {
  const t = useT();
  const colors = useColors();
  const theme = useViewTheme();
  const { session, snapshot } = useBuiltInViewSession(filePath, title, source, theme);
  const report = useCallback((w: number, h: number) => session?.setViewport(Math.round(w - CARD_PAD * 2), Math.round(h - CARD_PAD * 2)), [session]);
  if (!viewsAvailable()) {
    return (
      <Text style={{ padding: 20, fontFamily: fonts.sans.regular, fontSize: 15, color: colors.textMuted }}>
        {t("mobile.views.missing")}
      </Text>
    );
  }
  return <ViewBody session={session} snapshot={snapshot} colors={colors} dark={theme.dark} onArea={report} />;
}

/** How tall an inline view (a ```view block in a reply) grows inside its bubble before it scrolls. */
const INLINE_MAX_H = 480;

/**
 * An inline Stella View (a ```view block in a reply, @stella/contracts/inline-views), drawn live
 * inside the reply's bubble with no card around it. It runs locally from the reply's source, like
 * a built-in view. Where it can't run (a build without the views engine, a view that fails, the
 * long-press menu's copy of the bubble), it shows as one line naming it, never as its source.
 */
export function InlineViewBody({ filePath, title, source, live = true }: { filePath: string; title: string; source: string; live?: boolean }) {
  const colors = useColors();
  if (!live || !viewsAvailable()) return <InlineViewChip title={title} colors={colors} />;
  return <InlineViewRun filePath={filePath} title={title} source={source} colors={colors} />;
}

function InlineViewRun({ filePath, title, source, colors }: { filePath: string; title: string; source: string; colors: Colors }) {
  const theme = useViewTheme();
  const { session, snapshot } = useBuiltInViewSession(filePath, title, source, theme);
  const dispatch = useCallback((handler: number, value?: unknown) => session?.dispatch(handler, value), [session]);
  const report = useCallback(
    (e: LayoutChangeEvent) => {
      session?.setViewport(Math.round(e.nativeEvent.layout.width), INLINE_MAX_H);
      rememberHeight(filePath, e.nativeEvent.layout.height);
    },
    [session, filePath],
  );
  useEffect(() => {
    if (snapshot?.tree) rememberTree(filePath, snapshot.tree, theme.dark);
  }, [snapshot?.tree, filePath, theme.dark]);
  const problem = snapshot?.problem ?? null;
  // Until its run draws (the chat just opened, the app relaunched), the tree it last drew stands in, still.
  const tree = snapshot?.tree ?? (problem ? null : rememberedTree(filePath, theme.dark));
  if (!tree) {
    // A block that never drew is left out of the reply, never shown broken.
    if (problem) return null;
    return <InlineViewHold height={rememberedHeight(filePath) ?? PENDING_H} />;
  }
  return (
    <KeyChords session={session} keys={snapshot?.keys ?? NO_KEYS} autoFocus={false} fill={false}>
      <ViewScrollArea style={{ maxHeight: INLINE_MAX_H }} contentStyle={{ paddingVertical: 4 }} nestedScrollEnabled keyboardShouldPersistTaps="handled" onLayout={report}>
        <ViewDrawBoundary tree={tree} colors={colors}>
          <ViewRoot tree={tree} dispatch={dispatch} colors={colors} dark={theme.dark} sealed />
        </ViewDrawBoundary>
      </ViewScrollArea>
    </KeyChords>
  );
}

/** The space a block that never drew yet takes (about a compact widget's), so the bubble barely moves when it lands. */
const PENDING_H = 96;
const NO_KEYS: readonly string[] = [];

/** Holds an inline view's place, empty, while it streams in or its run starts. */
export function InlineViewHold({ height = PENDING_H }: { height?: number }) {
  return <View style={{ height }} />;
}

/** An inline view that isn't drawn: its name in one quiet pill, and why when it failed. */
export function InlineViewChip({ title, colors, note, onRetry }: { title: string; colors: Colors; note?: string; onRetry?: () => void }) {
  const t = useT();
  const name = title || t("app.chat.inlineView.untitled");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }} accessibilityRole="text" accessibilityLabel={note ? `${name}. ${note}` : name}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%", paddingHorizontal: 10, height: 28, borderRadius: 14, backgroundColor: mix(colors.text, 8, colors.background) }}>
        <ViewIcon name="layout-grid" size={14} color={colors.textMuted} />
        <Text style={{ fontFamily: fonts.sans.medium, fontSize: 14, color: colors.text, flexShrink: 1 }} numberOfLines={1}>
          {name}
        </Text>
      </View>
      {note ? (
        <Text style={{ flex: 1, fontFamily: fonts.sans.regular, fontSize: 13, color: colors.textMuted }} numberOfLines={2}>
          {note}
        </Text>
      ) : null}
      {onRetry ? (
        <Pressable onPress={onRetry} hitSlop={8} accessibilityRole="button" accessibilityLabel={t("common.tryAgain")} style={{ padding: 2 }}>
          <ViewIcon name="rotate-ccw" size={16} color={colors.textMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** A view opened from Apps, full screen and live outside its chat; mounted once on the Apps page. */
export function AppViewHost() {
  const t = useT();
  const colors = useColors();
  const open = useAppView();
  const { view, missing } = useIndexedView(open?.id ?? null);
  const title = view?.title ?? open?.title ?? "";
  return (
    <Modal visible={open !== null} animationType="slide" presentationStyle={Platform.OS === "ios" ? "pageSheet" : "fullScreen"} onRequestClose={closeAppView}>
      {open ? (
        <FullScreenFrame title={title} onClose={closeAppView} actions={isComputerView(open.id) ? undefined : <ViewShareAction viewId={open.id} title={title} />}>
          {view && viewsAvailable() ? (
            <AppViewBody view={view} />
          ) : missing || view ? (
            <Text style={{ padding: 20, fontFamily: fonts.sans.regular, fontSize: 15, color: colors.textMuted }}>{t("mobile.views.missing")}</Text>
          ) : (
            <ActivityIndicator color={colors.textMuted} style={{ marginTop: 32 }} />
          )}
        </FullScreenFrame>
      ) : null}
    </Modal>
  );
}
