import { RunePageFrame } from "./RunePageFrame";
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
import { isScriptedPage, type ScriptedPage } from "./HtmlViewFrame";
import { HtmlViewPreview } from "./HtmlViewPreview";
import type { ViewSnapshot } from "@stella/views/session";
import { openIndexedView } from "../apps/open-indexed-view";
import { readIndexedViewAlias, useOwnViewDriveOpener } from "./view-drive-access";

export const VIEW_TILE_W = EVIDENCE_TILE_WIDTH.page;
const DESIGN_W = 400;
const DESIGN_H = (DESIGN_W * MEDIA_TILE_HEIGHT) / VIEW_TILE_W;
const DESIGN_PAD = 16;
const SCALE = VIEW_TILE_W / DESIGN_W;
const SETTLE_MS = 900;
const STILLS_MAX = 96;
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
export function noteViewScreen(filePath: string, dark: boolean, tree: ViewChild, sourceHash?: string): void {
  keepStill(stillKey(filePath, dark), filePath, tree, sourceHash ?? null);
}
const current = (still: Still | undefined, version: number): ViewChild | null => (still && still.at !== null && still.at >= version ? still.tree : null);

export const ViewPreviewCard = memo(function ViewPreviewCard({ filePath, title, version, onOpen }: { filePath: string; title: string; version: number; onOpen: () => void }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views;
  const key = stillKey(filePath, tk.dark);
  const [still, setStill] = useState<ViewChild | null>(() => current(stills.get(key), version) ?? stills.get(key)?.tree ?? null);
  const [failed, setFailed] = useState(false);
  const [rune, setRune] = useState<ViewSnapshot | null>(null);
  const [page, setPage] = useState<ScriptedPage | null>(null);
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const }), [tk]);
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
    setStill(current(stills.get(key), version) ?? stills.get(key)?.tree ?? null);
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
        attempts.set(attemptKey(key, version), startedAt);
      }
      release?.();
      release = null;
    };
    const running = Boolean(views.snapshot(filePath)?.tree);
    let pad = DESIGN_PAD;
    release = views.subscribe(filePath, themeRef.current, (snapshot) => {
      setRune(snapshot.rune ? snapshot : null);
      if (snapshot.rune) { setPage(null); return; }
      if (isScriptedPage(snapshot)) {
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
  const open = useCallback((path: string) => {
    const alias = readIndexedViewAlias(path);
    if (alias) void openIndexedView(alias).catch(onOpen);
    else onOpen();
  }, [onOpen]);
  const openDrive = useOwnViewDriveOpener(filePath);
  const inset = still && typeof still === "object" && still.t === "Rune" ? 0 : DESIGN_PAD;
  const placeholder = (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center>
      <Icon icon={withStroke(Icons.stella.AppWindowMac, 1.6)} size={22} color={failed ? tk.c.textMuted : tk.c.border} />
    </box>
  );
  return (
    <col w={VIEW_TILE_W} gap={5}>
      <box w="full" h={MEDIA_TILE_HEIGHT} radius={radius.lg} clip={radius.lg} fill={tk.c.background}>
        {rune && onScreen ? (
          <col absolute={{ left: 0, top: 0 }} w={DESIGN_W} h={DESIGN_H} scale={SCALE} origin={[0, 0]} inert>
            <RunePageFrame id={`${scope}-page`} filePath={filePath} snapshot={rune} theme={theme} title={title} still />
          </col>
        ) : page && onScreen ? (
          <HtmlViewPreview filePath={filePath} snapshot={page} title={title} theme={theme} width={DESIGN_W} height={DESIGN_H} scale={SCALE} fallback={placeholder} />
        ) : still ? (
          <col absolute={{ left: 0, top: 0 }} w={DESIGN_W} h={DESIGN_H} pad={inset} scale={SCALE} origin={[0, 0]} inert enter={{ opacity: 0, dur: 0.2, bounce: 0 }}>
            <ViewRoot mediaFile={filePath} tree={still} dispatch={NOOP} scope={scope} maxHeight={DESIGN_H - inset * 2} front={false} mode={STILL} openDrive={openDrive} />
          </col>
        ) : placeholder}
        <box
          absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
          role="button"
          focusable
          label={title ? t("shell.display.viewKit.openTitle", { title }) : t("common.open")}
          title={title}
          cursor="pointer"
          hoverFill={hover.hover}
          focusRing={{ color: tk.c.ring, width: 2, offset: -2 }}
          onPress={() => open(filePath)}
        />
        <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.lg} border={tk.c.panelSurfaceBorder} inert />
      </box>
      <text size={fontSize.xs} lineHeight={fontSize.xs * 1.3} color={tk.c.mutedForeground} nowrap truncate>
        {title}
      </text>
    </col>
  );
});
