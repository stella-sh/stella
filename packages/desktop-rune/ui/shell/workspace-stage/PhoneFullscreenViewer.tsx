import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import type { ChatContext } from "@/shared/types/desktop";
import { useChatComposer } from "@/context/use-chat-runtime";
import { getComposerAppSelections } from "@/features/chat/composer-context";
import { DOCKED, fileViewer, VIEWER_SELECTION_SURFACE, type ViewerSurface } from "@/features/workspace-display/file-viewer-store";
import type { FileEntry } from "@/features/workspace-display/files-index";
import { useViewerItem, viewerItems } from "@/features/workspace-display/viewer-items";
import type { DisplayTab } from "@/features/workspace-display/types";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { translateNow, useLocale, useT } from "@/shared/i18n";
import { fileMenu, linkMenu, type MenuBuilder, type MenuSection } from "@/platform/context-menu";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { ViewerItemContext, ViewerSurfaceContext } from "@/shell/workspace-stage/viewer-item-context";
import { showSibling, useViewerSiblings, type StripSet } from "@/shell/workspace-stage/viewer-siblings";
import { useGeometry } from "./viewer-geometry";
import { PhoneViewerPager, type PagerBody } from "./PhoneViewerPager";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { Icon, Icons, RetainedSurface, withStroke, type IconData } from "../../kit";
import { setViewKind, useIndexedView, viewKindOf } from "../../apps/view-kind";
import { MENU_GLASS_RADIUS, menuGlass } from "../../kit/menu-glass";
import { alpha, AppModeScope, derive, layer, look, mix, mixOklch, useTokens, type Tokens, fixed, fontSize, radius } from "../../theme";
import { phoneViewerMaterial } from "../phone-viewer-material";
import { chromeGlass, COMPOSER_GLASS_ID, GlassSheen } from "../glass";
import { CHAT_GLIDE } from "../../chat/glide";
import { notePhoneMoment, notePhoneViewerRowTop, PHONE_COMPOSER_ABOVE_ID, phoneBottomBarBase, phoneFileSaver, setPhoneViewerCovers, usePhoneComposerHasAbove, usePhoneComposerReach, usePhoneSafeBottom, usePhoneSafeTop, ViewerInsetsContext } from "../phone";
import { DeferredDisplayContent } from "../sidebar-sections/DeferredDisplayContent";
import { SharedLinksPanel, shareMenuSection, useFileShareControl, useViewId, useViewShareControl, type ShareControl } from "../display/canvas-tab/CanvasShareBar";
import { useCanvasShare } from "@/features/canvas-share/canvas-share-context";
import { undoTarget, type ViewVersion } from "@stella/views/history";
import { restoreViewVersion, useViewHistory, versionAuthor, versionTime } from "../../views/ViewHistory";
import { isViewFile } from "../../views/ViewTabContent";
import { FLUSH_SET_GAP, FlushSheetEdge, FlushTileMarks, flushCorners, flushRadius, shortWhen, type Corners } from "./flush-cuts";
import { deferStripThumbnails, pngAspect, useDriveStripThumbnail, useStripThumbnail } from "./strip-thumbnails";

// The phone viewer's own type and corners, matched to iOS (between the shared tokens).
const TILE_MARK_SIZE = 8.5;
const BAR_PILL_RADIUS = 22;
const BAR_META_SIZE = 12.5;
const MENU_TITLE_SIZE = 14.5;

type DragEvent = { phase: string; dx: number; dy: number; x: number; y: number };
type ChatAppSelection = NonNullable<ChatContext["appSelections"]>[number];
export type PhoneViewerPlacedBody = { item: DisplayTab; surface: ViewerSurface; active: boolean };

const IMMEDIATE_KINDS: ReadonlySet<DisplayTab["kind"]> = new Set(["image", "video", "audio"]);

// Above the phone's tab pages (40) and top bar (41), and below the persistent bottom tab bar (48),
// dialogs (50) and drawer veil (60) so the app's bottom shell stays visible.
const VIEWER_RAISE = 44;
const CHROME_RAISE = 46;
/** The viewer appears and goes in the frame it's asked to, with no slide; only a pull let go short of dismissing springs back. */
const INSTANT = { dur: 0 };
const SNAP_BACK = { dur: 0.28, bounce: 0 };
const closeViewer = () => fileViewer.close();
/** Mounting by a tap would fade in on Rune's default presence; the viewer and its chrome show whole instead. */
const NO_PRESENCE = { opacity: 1 };
/** How long after an item opens everything the viewer mounts lands at once (Rune fades each new element in on its own). */
const OPEN_LANDS_MS = 150;
const DISMISS_PULL = 76;
const BAR_CONTROL_H = 44;
const COMPOSER_PILL_H = 56;
/** Between the composer's pill (or the cards above it) and the viewer's row over it. */
const ROW_GAP = 8;
const STRIP_TILE = 46;
const NEAR_ITEMS = 18;
const NOTHING = () => {};

/** Crisp horizontal carousel / media-filmstrip glyph (center card flanked by peeking sibling frames). */
const CarouselIcon: IconData = {
  name: "viewer/carousel",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6.75" y="4.5" width="10.5" height="15" rx="2.5"/><path d="M4 7.25a1.5 1.5 0 0 0-1.5 1.5v6.5a1.5 1.5 0 0 0 1.5 1.5"/><path d="M20 7.25a1.5 1.5 0 0 1 1.5 1.5v6.5a1.5 1.5 0 0 1-1.5 1.5"/></g>`,
};

/** Subtle upward chevron signaling the center filename pill opens a Liquid Glass options menu above it. */
const ChevronUpIcon: IconData = {
  name: "viewer/chevron-up",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="m6.5 14.75 5.5-5.5 5.5 5.5"/></g>`,
};

const stripLook = (t: Tokens) =>
  derive(t, "phone-viewer-strip", (k) => ({
    item: mixOklch(k.c.foreground, 8, "transparent"),
    empty: mixOklch(k.c.foreground, 10, "transparent"),
  }));


const payloadPath = (payload: DisplayTabPayload | undefined): string | null => {
  if (!payload) return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.filePath === "string") return record.filePath;
  if (payload.kind === "media") {
    const asset = payload.asset as Record<string, unknown>;
    if (typeof asset.filePath === "string") return asset.filePath;
    if (Array.isArray(asset.filePaths) && typeof asset.filePaths[0] === "string") return asset.filePaths[0];
  }
  if (payload.kind === "url" && typeof record.url === "string") return record.url;
  return null;
};

const localFilePath = (payload: DisplayTabPayload | undefined): string | null => (payload?.kind === "url" ? null : payloadPath(payload));

const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message ? err.message : fallback);

const withViewerSelection = (prev: ChatContext | null, itemId: string, selection: ChatAppSelection | null): ChatContext | null => {
  const current = getComposerAppSelections(prev);
  const others = current.filter((entry) => entry.surface !== VIEWER_SELECTION_SURFACE || entry.anchor?.path !== itemId);
  return { ...(prev ?? { window: null }), appSelection: null, appSelections: selection ? [...others, selection] : others };
};

function useViewerChatAttachment(item: DisplayTab): { added: boolean; toggle: () => void } | null {
  const composer = useChatComposer();
  const { detail } = useViewerItem(item.id);
  const setChatContext = composer.setChatContext;
  const added = getComposerAppSelections(composer.chatContext).some((entry) => entry.surface === VIEWER_SELECTION_SURFACE && entry.anchor?.path === item.id);
  const toggle = useCallback(() => {
    if (added) {
      setChatContext((prev) => withViewerSelection(prev, item.id, null));
      return;
    }
    const label = detail ? `${item.title} · ${detail}` : item.title;
    const path = payloadPath(item.payload);
    setChatContext((prev) =>
      withViewerSelection(prev, item.id, {
        label,
        snapshot: [`The user attached this from Stella's viewer: ${label}.`, path ? `Location: ${path}` : null].filter(Boolean).join("\n"),
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        surface: VIEWER_SELECTION_SURFACE,
        anchor: { kind: VIEWER_SELECTION_SURFACE, path: item.id },
      }),
    );
  }, [added, detail, item, setChatContext]);
  return { added, toggle };
}

/** `owner`: a Drive file in a paired computer's own Drive (its chat), whose picture comes only from there. */
type ThumbSource = { kind: "image" | "video" | "pdf"; filePath: string; drivePath: string | null; owner: string | null };

const thumbSourceOf = (entry: FileEntry): ThumbSource | null => {
  const payload = entry.payload;
  const drivePath = payload.cloudDrivePath ?? null;
  const owner = drivePath ? (payload.cloudDriveOwner ?? null) : null;
  if (payload.kind === "media" && payload.asset.kind === "image" && payload.asset.filePaths[0]) return { kind: "image", filePath: payload.asset.filePaths[0], drivePath, owner };
  if (payload.kind === "media" && payload.asset.kind === "video") return { kind: "video", filePath: payload.asset.filePath, drivePath, owner };
  if (payload.kind === "pdf") return { kind: "pdf", filePath: payload.filePath, drivePath, owner };
  return null;
};

const extensionOf = (entry: FileEntry): string | null => {
  const payload = entry.payload as Record<string, unknown>;
  const path = typeof payload.filePath === "string" ? payload.filePath : entry.title;
  const match = /\.([a-z0-9]{1,5})$/i.exec(path);
  return match ? match[1]!.toUpperCase() : null;
};

function ThumbImage({ url }: { url: string | null }) {
  const l = stripLook(useTokens());
  return url ? <image src={url} fit="cover" w="full" h="full" /> : <box w="full" h="full" fill={l.empty} />;
}

function Thumb({ source }: { source: ThumbSource }) {
  const local = useStripThumbnail(source.kind, source.filePath, !source.drivePath);
  const drive = useDriveStripThumbnail(source.kind, source.drivePath ?? "", Boolean(source.drivePath), source.owner);
  return <ThumbImage url={source.drivePath ? drive : local} />;
}

function PageThumb({ source, size }: { source: ThumbSource; size: number }) {
  const local = useStripThumbnail(source.kind, source.filePath, !source.drivePath);
  const drive = useDriveStripThumbnail(source.kind, source.drivePath ?? "", Boolean(source.drivePath), source.owner);
  const url = source.drivePath ? drive : local;
  if (!url) return null;
  const aspect = pngAspect(url);
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={fixed.white} clip={0}>
      {aspect && aspect > 1 ? <image src={url} w={size} h={size * aspect} /> : <image src={url} fit="cover" w="full" h="full" />}
    </box>
  );
}

const filmstripItemId = (entry: FileEntry) => `phone-viewer-strip-item-${entry.id}`;

function FilmstripTile({ entry, current, fromId, near, corners, cut }: { entry: FileEntry; current: boolean; fromId: string; near: boolean; corners: Corners; cut: boolean }) {
  const t = useTokens();
  const l = stripLook(t);
  const source = thumbSourceOf(entry);
  const ext = source && source.kind !== "pdf" ? null : extensionOf(entry);
  return (
    <box
      id={filmstripItemId(entry)}
      role="button"
      label={entry.title}
      selected={current}
      focusable
      w={STRIP_TILE}
      h={STRIP_TILE}
      shrink={false}
      clip={0}
      center
      fill={l.item}
      opacity={current ? 1 : 0.86}
      pressScale={0.94}
      motion={{ dur: 0.16 }}
      onPress={current ? undefined : () => showSibling(fromId, entry)}
    >
      {source && source.kind !== "pdf" ? (
        near ? <Thumb source={source} /> : <box w="full" h="full" fill={l.empty} />
      ) : (
        <col align="center" gap={2}>
          <DisplayTabIcon kind={entry.kind} size={16} color={t.c.textWeak} />
          {ext ? (
            <text size={TILE_MARK_SIZE} weight={600} tracking={0.34} lineHeight={TILE_MARK_SIZE} color={t.c.textWeak}>
              {ext}
            </text>
          ) : null}
        </col>
      )}
      {source?.kind === "pdf" && near ? <PageThumb source={source} size={STRIP_TILE} /> : null}
      {source?.kind === "video" ? (
        <box absolute={{ right: 3, bottom: 3 }} w={15} h={15} radius={radius.md} center fill={fixed.shade(0.55)}>
          <Icon icon={Icons.stella.Play} size={9} color={fixed.white} />
        </box>
      ) : null}
      <FlushTileMarks t={t} current={current} corners={corners} cut={cut} vertical={false} />
    </box>
  );
}

/** Floating horizontal filmstrip: 0 px when closed, smoothly revealed above the 3-element row on tap. */
function FloatingFilmstrip({ item, items, index, sets, set, viewportWidth, onLayout }: { item: DisplayTab; items: readonly FileEntry[]; index: number; sets: readonly StripSet[]; set: StripSet | null; viewportWidth: number; onLayout: (r: { y: number }) => void }) {
  const current = items[index] ?? null;
  // Reveal the open item once: when it opens or another takes its place. Keyed by the tile id,
  // not the entry object: every chat event and file-index change rebuilds the entries, and
  // revealing again on each would halt the user's scrolling and pull the strip back.
  const currentTile = current ? filmstripItemId(current) : null;

  useLayoutEffect(() => {
    deferStripThumbnails();
  }, [item.id]);

  useEffect(() => {
    if (currentTile) void stella.engine.scroll.intoView(currentTile).catch(() => {});
  }, [currentTile]);

  return (
    <FloatingFilmstripShell item={item} items={items} index={index} sets={sets} set={set} maxWidth={viewportWidth - STRIP_SIDE_MARGIN * 2} onLayout={onLayout} />
  );
}

const STRIP_RADIUS = flushRadius(STRIP_TILE);
const STRIP_SIDE_MARGIN = 8;
/** The line the filmstrip stands on: the row's top (the row is BAR_CONTROL_H tall with 8 pt under it; the strip keeps its own 8 pt gap). */
const STRIP_SLOT = { left: 0, right: 0, bottom: BAR_CONTROL_H + 8 } as const;

function FloatingFilmstripShell({ item, items, index, sets, set, maxWidth, onLayout }: { item: DisplayTab; items: readonly FileEntry[]; index: number; sets: readonly StripSet[]; set: StripSet | null; maxWidth: number; onLayout: (r: { y: number }) => void }) {
  const t = useTokens();
  const locale = useLocale();
  const caption = sets.length > 1 && set ? shortWhen(set.at, locale) : null;
  const material = phoneViewerMaterial(t, "controls");
  return (
    <row
      id="phone-viewer-filmstrip"
      role="navigation"
      label="Session files"
      selfAlign="center"
      maxW={maxWidth}
      mb={8}
      radius={BAR_PILL_RADIUS}
      px={7}
      py={4}
      fx={material.fx}
      shadows={material.shadows}
      fill={material.fill ?? "transparent"}
      border={material.border}
      enter={{ opacity: 0, y: 12, scale: 0.96, dur: 0.24, bounce: 0.08 }}
      exit={{ opacity: 0, y: 10, scale: 0.97, dur: 0.16 }}
      onLayout={onLayout}
    >
      <GlassSheen radius={BAR_PILL_RADIUS} />
      {/* Items joining or leaving land at once (`instant`), preventing scroll-anchoring creep. */}
      <row id="phone-viewer-filmstrip-list" role="list" align="center" gap={FLUSH_SET_GAP} px={6} py={6} minW={0} shrink clip={14} scrollX instant>
        {sets.map((run) => {
          const count = run.end - run.start;
          return (
            <row key={run.key} role="group" label={shortWhen(run.at, locale)} shrink={false} radius={STRIP_RADIUS} clip={STRIP_RADIUS}>
              {items.slice(run.start, run.end).map((entry, offset) => (
                <FilmstripTile
                  key={entry.id}
                  entry={entry}
                  current={entry.id === item.id}
                  fromId={item.id}
                  near={Math.abs(run.start + offset - index) <= NEAR_ITEMS}
                  corners={flushCorners(STRIP_RADIUS, offset, count, false)}
                  cut={offset > 0}
                />
              ))}
              <FlushSheetEdge t={t} radius={STRIP_RADIUS} />
            </row>
          );
        })}
      </row>
      {caption ? (
        <row id="phone-viewer-filmstrip-when" selfAlign="center" shrink={false} minW={52} justify="start" pl={2} pr={4} inert>
          <text size={fontSize["2xs"]} weight={500} lineHeight={12} color={t.c.textWeak} nowrap>
            {caption}
          </text>
        </row>
      ) : null}
    </row>
  );
}

/** Symmetric 44 pt circular button used on the left (back ‹) and right (filmstrip carousel). */
function GlassCircleButton({
  id,
  label,
  icon,
  iconSize = 19,
  strokeWidth = 2,
  active = false,
  disabled = false,
  onPress,
}: {
  id: string;
  label: string;
  icon: IconData;
  iconSize?: number;
  strokeWidth?: number;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <GlassCircleButtonInner id={id} label={label} icon={icon} iconSize={iconSize} strokeWidth={strokeWidth} active={active} disabled={disabled} onPress={onPress} />
  );
}

function GlassCircleButtonInner({
  id,
  label,
  icon,
  iconSize,
  strokeWidth,
  active,
  disabled,
  onPress,
}: {
  id: string;
  label: string;
  icon: IconData;
  iconSize: number;
  strokeWidth: number;
  active: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const t = useTokens();
  const m = phoneViewerMaterial(t, "controls");
  const color = active ? t.c.primary : disabled ? alpha(t.c.textStrong, 0.32) : t.c.textStrong;
  const r = BAR_CONTROL_H / 2;
  return (
    <box
      id={id}
      role="button"
      label={label}
      checked={active}
      disabled={disabled}
      focusable={!disabled}
      w={BAR_CONTROL_H}
      h={BAR_CONTROL_H}
      radius={r}
      center
      shrink={false}
      fx={m.fx}
      shadows={m.shadows}
      fill={m.fill ?? "transparent"}
      border={m.border}
      pressScale={disabled ? undefined : 0.92}
      onPress={disabled ? undefined : onPress}
    >
      <GlassSheen radius={r} />
      <Icon icon={strokeWidth ? withStroke(icon, strokeWidth) : icon} size={iconSize} color={color} />
    </box>
  );
}

/** One row inside the Liquid Glass filename options menu. */
function OptionsMenuRow({
  id,
  icon,
  label,
  trailing,
  active = false,
  destructive = false,
  disabled = false,
  spin = false,
  onPress,
}: {
  id: string;
  icon: IconData;
  label: string;
  trailing?: string;
  active?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  spin?: boolean;
  onPress: () => void;
}) {
  const t = useTokens();
  const fg = destructive ? mix(t.c.destructive, 82, t.c.textStrong) : active ? t.c.primary : t.c.textStrong;
  const iconFg = destructive ? fg : active ? t.c.primary : t.c.textWeak;
  return (
    <row
      id={id}
      role="menuitem"
      label={label}
      disabled={disabled}
      focusable={!disabled}
      w="full"
      minH={44}
      px={14}
      gap={12}
      align="center"
      radius={MENU_GLASS_RADIUS - 7}
      pressFill={mixOklch(t.c.foreground, t.dark ? 11 : 7, "transparent")}
      opacity={disabled ? 0.45 : 1}
      onPress={disabled ? undefined : onPress}
    >
      <Icon icon={withStroke(icon, 1.8)} size={17} color={iconFg} spin={spin ? 0.85 : undefined} />
      <text {...look(fontSize.lg, 500, { em: -0.015 })} color={fg} grow={1} minW={0} nowrap truncate>
        {label}
      </text>
      {trailing ? (
        <text {...look(fontSize.base, 500)} color={t.c.textWeak} nowrap shrink={false}>
          {trailing}
        </text>
      ) : null}
    </row>
  );
}

function OptionsMenuDivider() {
  const t = useTokens();
  return <box w="full" h={1} my={4} px={10} fill={mixOklch(t.c.foreground, t.dark ? 10 : 8, "transparent")} />;
}

/**
 * Single 3-element floating floating row right above the composer:
 * - Left: circular back chevron (`‹`)
 * - Center: flexing filename pill (`[icon] filename [detail] ⌃`) that opens a Liquid Glass options menu upwards
 * - Right: symmetric circular carousel/filmstrip toggle button (no numeric count)
 */
function FloatingThumbBar({
  item,
  viewportWidth,
  status,
  meta,
  hasSiblings,
  stripOpen,
  menuOpen,
  onToggleStrip,
  onSetMenuOpen,
  onPull,
  onClose,
  onStatus,
}: {
  item: DisplayTab;
  viewportWidth: number;
  status: string | null;
  meta: string | null;
  hasSiblings: boolean;
  stripOpen: boolean;
  menuOpen: boolean;
  onToggleStrip: () => void;
  onSetMenuOpen: (open: boolean) => void;
  onPull: (d: DragEvent) => void;
  onClose: () => void;
  onStatus: (msg: string) => void;
}) {
  const t = useT();
  const { actions } = useViewerItem(item.id);
  const drivePath = item.payload?.cloudDrivePath ?? null;
  const driveOwner = item.payload?.cloudDriveOwner ?? null;
  const path = item.payload?.replySourcePath ?? drivePath ?? payloadPath(item.payload);
  const filePath = drivePath ? null : localFilePath(item.payload);
  const attachment = useViewerChatAttachment(item);
  const fileShare = useFileShareControl({ kind: "file", drivePath, driveOwner, filePath });
  const sharing = fileShare.busy;
  const [saving, setSaving] = useState(false);
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    setSaving(false);
    setArmed(false);
  }, [item.id]);

  useEffect(() => {
    if (!menuOpen) setArmed(false);
  }, [menuOpen]);

  const shareService = useCanvasShare();
  // A Stella View shares as a view (a live link with its own visibility), not as its source file.
  const viewFile = item.payload?.kind === "canvas-html" && !item.payload.driveBacked && isViewFile(item.payload.filePath) ? item.payload.filePath : null;
  // Every file saves the same way, wherever it lives: the phone hands it to the system's save or share screen.
  const canSave = Boolean(phoneFileSaver()) && !viewFile && Boolean(drivePath || filePath);
  const canShare = !item.payload?.replySourcePath && !viewFile && Boolean(drivePath || filePath);
  // Share and Shared links live here, in the pill's menu, rather than floating over the page.
  const viewShare = Boolean(shareService && viewFile);
  const sharedLinks = Boolean(shareService && item.kind === "canvas");
  // Only a web page opens in the browser: a Drive file would need a public link, and making one (or
  // refreshing an old one with this version) is what Share link does, never Open.
  const canOpenBrowser = item.payload?.kind === "url";
  const remove = item.payload?.replySourcePath ? undefined : actions?.remove;

  const closeMenu = useCallback(() => onSetMenuOpen(false), [onSetMenuOpen]);

  const save = useCallback(() => {
    closeMenu();
    const saver = phoneFileSaver();
    if (saving || !saver) return;
    // A chat upload goes under the name it was attached with, not its stored one ("1f0f19f4-photo.png").
    const target = drivePath
      ? { name: chatAttachmentDisplayName(drivePath), drivePath, owner: driveOwner }
      : filePath
        ? { name: chatAttachmentDisplayName(filePath), path: filePath }
        : null;
    if (!target) return;
    setSaving(true);
    void saver(target)
      .then((result) => {
        if (result === "saved") onStatus("Saved");
      })
      .catch((err) => onStatus(errorText(err, "Couldn't save")))
      .finally(() => setSaving(false));
  }, [closeMenu, driveOwner, drivePath, filePath, onStatus, saving]);

  // One state-aware Share for the file: not shared copies a new public link; shared copies its link.
  const share = useCallback(() => {
    closeMenu();
    if (fileShare.busy) return;
    if (fileShare.status === "public") fileShare.copyLink();
    else if (fileShare.status === "private") fileShare.copyPublicLink();
  }, [closeMenu, fileShare]);
  const stopSharing = useCallback(() => {
    closeMenu();
    fileShare.stopSharing();
  }, [closeMenu, fileShare]);

  const openInBrowser = useCallback(() => {
    closeMenu();
    if (item.payload?.kind === "url" && path) openExternalUrl(path);
  }, [closeMenu, item.payload?.kind, path]);

  const copyBody = useCallback(async () => {
    closeMenu();
    if (!actions?.copy) return;
    try {
      await actions.copy();
      onStatus("Copied");
    } catch (err) {
      onStatus(errorText(err, "Couldn't copy"));
    }
  }, [actions, closeMenu, onStatus]);

  const copyPath = useCallback(async () => {
    closeMenu();
    if (!path) return;
    if (await copyTextToClipboard(path)) onStatus(item.payload?.kind === "url" ? "Link copied" : "Path copied");
  }, [closeMenu, item.payload?.kind, onStatus, path]);

  const handleAttach = useCallback(() => {
    closeMenu();
    if (!attachment) return;
    const next = !attachment.added;
    attachment.toggle();
    onStatus(next ? "In chat" : "Removed");
  }, [attachment, closeMenu, onStatus]);

  const buildMenu: MenuBuilder = async () => {
    const sections: MenuSection[] = [];
    if (actions?.copy) sections.push([{ label: actions.copyLabel ?? translateNow("contextMenu.copy"), run: copyBody }]);
    if (item.payload?.kind === "url" && path) {
      sections.push(linkMenu(path).slice(1));
    } else if (filePath || drivePath) {
      sections.push(
        ...(await fileMenu(drivePath ? driveLinkTarget(drivePath) : filePath!, {
          addToChat: attachment
            ? { label: attachment.added ? translateNow("contextMenu.removeFromChat") : translateNow("contextMenu.addToChat"), run: attachment.toggle }
            : null,
        })()),
      );
      const shareSection = canShare ? shareMenuSection(fileShare, translateNow) : null;
      if (shareSection) sections.push(shareSection);
    }
    sections.push([{ label: t("contextMenu.closeViewer"), run: onClose }]);
    return sections;
  };
  useLayoutEffect(() => {
    viewerItems.setMenu(item.id, buildMenu);
  });

  const menuW = Math.min(286, Math.max(220, viewportWidth - 40));
  const pageW = Math.min(340, Math.max(menuW, viewportWidth - 24));

  return (
    <>
      <row id="phone-viewer-thumb-bar" w="full" px={8} mb={8} gap={8} h={BAR_CONTROL_H} align="center">
        <GlassCircleButton id="phone-viewer-close" label="Close" icon={Icons.stella.X} iconSize={18} strokeWidth={2.1} onPress={onClose} />

        <FilenameMenuTrigger
          item={item}
          status={saving && drivePath ? "Downloading…" : status}
          meta={meta}
          attached={Boolean(attachment?.added)}
          menuOpen={menuOpen}
          onPress={() => onSetMenuOpen(!menuOpen)}
          onPull={onPull}
        />

        {/* Always there, so files and views keep one three-piece row; with nothing else to page to it rests dimmed. */}
        <GlassCircleButton
          id="phone-viewer-strip-toggle"
          label={stripOpen ? "Hide files" : "Show files"}
          icon={CarouselIcon}
          iconSize={19}
          strokeWidth={0}
          active={stripOpen}
          disabled={!hasSiblings}
          onPress={onToggleStrip}
        />
      </row>

      {menuOpen ? (
        <AppModeScope>
          <FilenameOptionsMenu
            width={menuW}
            pageWidth={pageW}
            onDismiss={closeMenu}
            viewFile={viewFile}
            viewShare={viewShare}
            sharedLinks={sharedLinks}
            attachment={attachment}
            onAttach={handleAttach}
            canShare={canShare}
            sharing={sharing}
            shareStatus={fileShare.status}
            onShare={share}
            onStopShare={stopSharing}
            copyLabel={actions?.copy ? (actions.copyLabel ?? "Copy") : null}
            onCopy={() => void copyBody()}
            canSave={canSave}
            saving={saving}
            onSave={save}
            canOpenBrowser={canOpenBrowser}
            onOpenBrowser={openInBrowser}
            copyPathLabel={path && !viewFile ? (item.payload?.kind === "url" ? "Copy link" : "Copy path") : null}
            onCopyPath={() => void copyPath()}
            canDelete={Boolean(remove)}
            armed={armed}
            onDelete={() => {
              if (!armed) {
                setArmed(true);
                return;
              }
              closeMenu();
              remove?.();
            }}
          />
        </AppModeScope>
      ) : null}
    </>
  );
}

function FilenameMenuTrigger({
  item,
  status,
  meta,
  attached,
  menuOpen,
  onPress,
  onPull,
}: {
  item: DisplayTab;
  status: string | null;
  meta: string | null;
  attached: boolean;
  menuOpen: boolean;
  onPress: () => void;
  onPull: (d: DragEvent) => void;
}) {
  const t = useTokens();
  // The compositor returns the moving lens to its trigger's effect slot, under
  // the returning filename. Keep that slot through the landing (440 ms), never
  // during ordinary scrolling or a keyboard lift over the viewer.
  const [landing, setLanding] = useState(false);
  useEffect(() => {
    if (menuOpen) {
      setLanding(true);
      return;
    }
    if (!landing) return;
    const timer = setTimeout(() => setLanding(false), 650);
    return () => clearTimeout(timer);
  }, [menuOpen, landing]);
  const m = phoneViewerMaterial(t, "controls");
  const subtitle = status ?? (attached ? "In chat" : meta);
  return (
    <row
      id="phone-viewer-title-pill"
      role="button"
      label={`${item.title}, file options`}
      expanded={menuOpen}
      focusable
      grow={1}
      minW={0}
      h={BAR_CONTROL_H}
      px={14}
      gap={8}
      align="center"
      justify="between"
      radius={BAR_CONTROL_H / 2}
      fx={menuOpen || landing ? chromeGlass(t).controls.fx : m.fx}
      shadows={m.shadows}
      fill={m.fill ?? "transparent"}
      border={m.border}
      motion={INSTANT}
      pressScale={0.97}
      onPress={onPress}
      onDrag={onPull}
    >
      <GlassSheen radius={BAR_CONTROL_H / 2} />
      <row grow={1} minW={0} align="center" gap={7}>
        <DisplayTabIcon kind={item.kind} size={15} color={t.c.textWeak} />
        <text {...look(fontSize.md, 600, { em: -0.015 })} color={t.c.textStrong} nowrap truncate shrink minW={0}>
          {item.title}
        </text>
      </row>
      <row align="center" gap={6} shrink={false}>
        {subtitle ? (
          <text {...look(BAR_META_SIZE, 500)} color={status || attached ? t.c.primary : t.c.textWeak} nowrap enter="fade">
            {subtitle}
          </text>
        ) : null}
        <Icon icon={ChevronUpIcon} size={14} color={menuOpen ? t.c.primary : t.c.textWeak} />
      </row>
    </row>
  );
}

/** Pages of the menu that replaces the filename pill. */
type MenuPage = "menu" | "share" | "links" | "history";

function FilenameOptionsMenu({
  width,
  pageWidth,
  onDismiss,
  viewFile,
  viewShare,
  sharedLinks,
  attachment,
  onAttach,
  canShare,
  sharing,
  shareStatus,
  onShare,
  onStopShare,
  copyLabel,
  onCopy,
  canSave,
  saving,
  onSave,
  canOpenBrowser,
  onOpenBrowser,
  copyPathLabel,
  onCopyPath,
  canDelete,
  armed,
  onDelete,
}: {
  width: number;
  pageWidth: number;
  onDismiss: () => void;
  viewFile: string | null;
  viewShare: boolean;
  sharedLinks: boolean;
  attachment: { added: boolean; toggle: () => void } | null;
  onAttach: () => void;
  canShare: boolean;
  sharing: boolean;
  shareStatus: ShareControl["status"];
  onShare: () => void;
  onStopShare: () => void;
  copyLabel: string | null;
  onCopy: () => void;
  canSave: boolean;
  saving: boolean;
  onSave: () => void;
  canOpenBrowser: boolean;
  onOpenBrowser: () => void;
  copyPathLabel: string | null;
  onCopyPath: () => void;
  canDelete: boolean;
  armed: boolean;
  onDelete: () => void;
}) {
  const t = useTokens();
  const tr = useT();
  const g = menuGlass(t);
  const [page, setPage] = useState<MenuPage>("menu");
  // Mounted while open: its opening and its closing are sheet moments on the phone's lag recorder, as the top pill's panel's are.
  useLayoutEffect(() => {
    notePhoneMoment("sheet", 0.6);
    return () => notePhoneMoment("sheet", 0.6);
  }, []);
  const history = useViewHistory(viewFile ?? "");
  const undo = viewFile && !history.preview ? undoTarget(history.versions) : null;
  const hasHistory = Boolean(viewFile) && history.versions.length > 1;
  const sub = page !== "menu";
  return (
    <col
      id="phone-viewer-options-menu"
      role="menu"
      // Grows out of the file name's pill, over its own spot, and goes back into it on close: the
      // glass morph the top pill's menu opens with (`Panel replace`, `menuGlass().pillMorph`).
      anchor={{ to: "phone-viewer-title-pill", side: "top", align: "center", gap: -BAR_CONTROL_H }}
      raise={layer.menu}
      modal={{ clickOutside: true }}
      onDismiss={onDismiss}
      w={sub ? pageWidth : width}
      pad={7}
      radius={MENU_GLASS_RADIUS}
      border={g.border}
      fx={g.morphReplace ? g.pillMorph : g.fx}
      // Transparent fill marks the menu as painting over WKWebView so webCuts cuts its rounded Liquid Glass box cleanly.
      fill={g.fill ?? "transparent"}
      shadows={g.shadows}
      enter={g.morphReplace ? undefined : g.enter}
    >
      {page === "share" && viewFile ? (
        <MenuSubPage title={tr("shell.display.canvasShare.share")} onBack={() => setPage("menu")}>
          <ViewSharePage filePath={viewFile} />
        </MenuSubPage>
      ) : page === "links" ? (
        <MenuSubPage title={tr("shell.display.canvasShare.allSharedLinks")} onBack={() => setPage("menu")}>
          <SharedLinksPanel showTitle={false} />
        </MenuSubPage>
      ) : page === "history" && viewFile ? (
        <MenuSubPage title={tr("shell.display.viewHistory.title")} onBack={() => setPage("menu")}>
          <ViewVersionsPage filePath={viewFile} versions={history.versions} preview={history.preview} onPicked={onDismiss} />
        </MenuSubPage>
      ) : (
      // One riding child: the rounded clip and row fade share a single pass.
      <col w="full">
      {attachment ? (
        <OptionsMenuRow
          id="phone-viewer-menu-attach"
          icon={attachment.added ? Icons.stella.Check : Icons.stella.MessageSquare}
          label={attachment.added ? "Remove from chat" : "Attach to chat"}
          active={attachment.added}
          onPress={onAttach}
        />
      ) : null}
      {viewFile ? <AppsMenuRow filePath={viewFile} onDone={onDismiss} /> : null}
      {viewShare ? <OptionsMenuRow id="phone-viewer-menu-share" icon={Icons.stella.Link} label={tr("shell.display.canvasShare.share")} onPress={() => setPage("share")} /> : null}
      {sharedLinks ? <OptionsMenuRow id="phone-viewer-menu-shared-links" icon={Icons.stella.Link} label={tr("shell.display.canvasShare.allSharedLinks")} onPress={() => setPage("links")} /> : null}
      {undo && viewFile ? (
        <OptionsMenuRow
          id="phone-viewer-menu-undo"
          icon={Icons.stella.RotateCcw}
          label={tr("shell.display.viewHistory.undo")}
          onPress={() => {
            onDismiss();
            void restoreViewVersion(tr, viewFile, undo);
          }}
        />
      ) : null}
      {hasHistory ? <OptionsMenuRow id="phone-viewer-menu-history" icon={Icons.stella.History} label={tr("shell.display.viewHistory.title")} onPress={() => setPage("history")} /> : null}
      {canShare ? (
        <OptionsMenuRow
          id="phone-viewer-menu-share-link"
          icon={sharing ? Icons.stella.LoaderCircle : shareStatus === "public" ? Icons.stella.Copy : Icons.stella.Link}
          label={tr(shareStatus === "public" ? "shell.display.canvasShare.copyLink" : "contextMenu.copyPublicLink")}
          disabled={sharing || shareStatus === "loading"}
          spin={sharing}
          onPress={onShare}
        />
      ) : null}
      {canShare && shareStatus === "public" ? (
        <OptionsMenuRow id="phone-viewer-menu-stop-sharing" icon={Icons.stella.Lock} label={tr("shell.display.canvasShare.stopSharing")} disabled={sharing} onPress={onStopShare} />
      ) : null}
      {copyLabel ? <OptionsMenuRow id="phone-viewer-menu-copy" icon={Icons.stella.Copy} label={copyLabel} onPress={onCopy} /> : null}
      {canSave ? (
        <OptionsMenuRow
          id="phone-viewer-menu-save"
          icon={saving ? Icons.stella.LoaderCircle : Icons.stella.Download}
          label="Save"
          disabled={saving}
          spin={saving}
          onPress={onSave}
        />
      ) : null}
      {canOpenBrowser ? (
        <OptionsMenuRow
          id="phone-viewer-menu-open"
          icon={Icons.stella.ExternalLink}
          label="Open in browser"
          onPress={onOpenBrowser}
        />
      ) : null}
      {copyPathLabel ? <OptionsMenuRow id="phone-viewer-menu-copy-path" icon={Icons.stella.Link} label={copyPathLabel} onPress={onCopyPath} /> : null}
      {canDelete ? (
        <>
          <OptionsMenuDivider />
          <OptionsMenuRow
            id="phone-viewer-menu-delete"
            icon={Icons.stella.Trash2}
            label={armed ? tr("mobile.activityHub.files.tapAgainToDelete") : tr("mobile.common.delete")}
            destructive
            onPress={onDelete}
          />
        </>
      ) : null}
      </col>
      )}
    </col>
  );
}

/** A page inside the pill's menu (Share, Shared links, History): a back row over its content. */
function MenuSubPage({ title, onBack, children }: { title: string; onBack: () => void; children: ReactNode }) {
  const t = useTokens();
  const tr = useT();
  return (
    <col w="full" gap={4}>
      <row
        id="phone-viewer-menu-back"
        role="button"
        label={tr("common.back")}
        focusable
        w="full"
        minH={40}
        px={8}
        gap={6}
        align="center"
        radius={MENU_GLASS_RADIUS - 7}
        pressFill={mixOklch(t.c.foreground, t.dark ? 11 : 7, "transparent")}
        onPress={onBack}
      >
        <Icon icon={withStroke(Icons.stella.ChevronLeft, 2)} size={17} color={t.c.textWeak} />
        <text {...look(fontSize.lg, 600, { em: -0.015 })} color={t.c.textStrong} grow={1} minW={0} nowrap truncate>
          {title}
        </text>
      </row>
      <col w="full" px={10} pb={8}>
        {children}
      </col>
    </col>
  );
}

/** Add to Apps / Remove from Apps, as the Apps page's hold menu does, once the account's index lists the view. */
function AppsMenuRow({ filePath, onDone }: { filePath: string; onDone: () => void }) {
  const tr = useT();
  const view = useIndexedView(useViewId(filePath));
  if (!view) return null;
  const app = viewKindOf(view) === "app";
  return (
    <OptionsMenuRow
      id="phone-viewer-menu-apps"
      icon={Icons.stella.AppWindowMac}
      label={tr(app ? "app.apps.removeView" : "app.apps.addToApps")}
      onPress={() => {
        onDone();
        void setViewKind(view, app ? "view" : "app");
      }}
    />
  );
}

/** The view's Share actions, the same state-aware ones as the desktop Share menu. */
function ViewSharePage({ filePath }: { filePath: string }) {
  const tr = useT();
  const control = useViewShareControl(filePath);
  if (control.status === "public") {
    return (
      <>
        <OptionsMenuRow id="phone-viewer-share-copy" icon={Icons.stella.Copy} label={tr("shell.display.canvasShare.copyLink")} onPress={control.copyLink} />
        <OptionsMenuRow id="phone-viewer-share-open" icon={Icons.stella.ExternalLink} label={tr("shell.display.canvasShare.openInBrowser")} onPress={control.openInBrowser} />
        <OptionsMenuRow id="phone-viewer-share-stop" icon={Icons.stella.Lock} label={tr("shell.display.canvasShare.stopSharing")} disabled={control.busy} onPress={control.stopSharing} />
      </>
    );
  }
  return (
    <OptionsMenuRow
      id="phone-viewer-share-copy-public"
      icon={control.busy ? Icons.stella.LoaderCircle : Icons.stella.Globe}
      label={tr("contextMenu.copyPublicLink")}
      disabled={control.status === "loading" || control.busy}
      spin={control.busy}
      onPress={control.copyPublicLink}
    />
  );
}

/** The view's versions, newest first; choosing an older one previews it over the view (its bar offers Restore). */
function ViewVersionsPage({ filePath, versions, preview, onPicked }: { filePath: string; versions: readonly ViewVersion[]; preview: ViewVersion | null; onPicked: () => void }) {
  const t = useTokens();
  const tr = useT();
  const latest = versions.at(-1);
  if (!latest) return null;
  const shown = preview ?? latest;
  return (
    <col role="list" w="full" gap={2} maxH={320} scrollY>
      {[...versions].reverse().map((version) => (
        <row
          key={version.id}
          id={`phone-viewer-version-${version.id}`}
          role="menuitem"
          focusable
          w="full"
          minH={44}
          px={4}
          gap={10}
          align="center"
          radius={radius.lg}
          pressFill={mixOklch(t.c.foreground, t.dark ? 11 : 7, "transparent")}
          onPress={() => {
            globalThis.stella.views?.setPreview?.(filePath, version.id === latest.id ? null : version.id);
            onPicked();
          }}
        >
          <col grow={1} minW={0} gap={1}>
            <text {...look(MENU_TITLE_SIZE, 500, { em: -0.015 })} color={t.c.textStrong} nowrap truncate>
              {versionAuthor(tr, version)}
            </text>
            <text {...look(BAR_META_SIZE, 400)} color={t.c.textWeak} nowrap truncate>
              {version.id === latest.id ? tr("shell.display.viewHistory.current") : versionTime(version.createdAt)}
            </text>
          </col>
          {version.id === shown.id ? <Icon icon={withStroke(Icons.stella.Check, 2)} size={16} color={t.c.primary} /> : null}
        </row>
      ))}
    </col>
  );
}

/** Memoized: the pager moves its slot every frame of a drag without the content inside re-rendering. */
const ViewerBody = memo(function ViewerBody({ item, surface, active, drawn }: { item: DisplayTab; surface: ViewerSurface; active: boolean; drawn?: boolean }) {
  useLayoutEffect(() => () => viewerItems.setMenu(item.id, null), [item.id]);
  return (
    <RetainedSurface id={`file-viewer-item-${surface === DOCKED ? "docked" : "window"}-${item.id}`} active={active} drawn={drawn} layered>
      <ViewerSurfaceContext value={surface}>
        <ViewerItemContext value={item.id}>
          <DeferredDisplayContent render={item.render} immediate={IMMEDIATE_KINDS.has(item.kind)} />
        </ViewerItemContext>
      </ViewerSurfaceContext>
    </RetainedSurface>
  );
});

const renderDockedBody = (body: PagerBody) => <ViewerBody item={body.item} surface={DOCKED} active={body.active} drawn={body.drawn} />;

/**
 * Full-bleed edge-to-edge Mobile Rune viewer for every file and Stella View (V4 thumb-zone layout),
 * there the frame it is opened and gone the frame it is closed:
 * - Top of viewport is completely empty (zero floating pills over the content; scroll inset clears only the status bar).
 * - Bottom floating stack:
 *   1. On-demand horizontal Liquid Glass filmstrip (0 px by default, revealed cleanly above the thumb row)
 *   2. Single symmetric 3-element row: circular Back chevron (`‹`) · flexing filename pill (its chevron opens the options menu: Attach, Share, Shared links, Undo, History, Download…) · circular filmstrip toggle (dimmed with nothing to page to)
 * - Under that row, the chat's own composer (ChatColumn paints it above the viewer on the phone), so the
 *   draft, attachments and a dictation in progress are one and the same in the chat and over any file or view.
 */
export function PhoneFullscreenViewer({ item, bodies, onContextMenu }: { item: DisplayTab | null; bodies: PhoneViewerPlacedBody[]; onContextMenu: (id: string, at: { x: number; y: number }) => void }) {
  const t = useTokens();
  const geo = useGeometry();
  const safeTop = usePhoneSafeTop();
  const safeBottom = usePhoneSafeBottom();
  const open = Boolean(item);
  // Opened, the viewer is there in the next frame, over the chat whose composer it keeps in place;
  // closed, it's gone in the next (no sheet sliding in or out, from below or the side).
  const shown = item;
  const [pull, setPull] = useState<number | null>(null);
  const [settling, setSettling] = useState(false);
  const [stripOpen, setStripOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // The item just opened (or swapped) mounts whole, bar and composer included; after that the
  // menu and filmstrip keep their motion.
  const [landedId, setLandedId] = useState<string | null>(null);
  // An item the pager turned to slid in on the finger and its spring: it doesn't land at once.
  const [pagedTo, setPagedTo] = useState<string | null>(null);
  const shownId = shown?.id ?? null;
  const justOpened = shownId !== null && landedId !== shownId && pagedTo !== shownId;
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    if (wasOpen.current !== open) notePhoneMoment("viewer", 0.8);
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (!shownId) {
      setLandedId(null);
      return;
    }
    const timer = setTimeout(() => setLandedId(shownId), OPEN_LANDS_MS);
    return () => clearTimeout(timer);
  }, [shownId]);
  useEffect(() => {
    if (pagedTo && landedId === pagedTo) setPagedTo(null);
  }, [landedId, pagedTo]);

  // Where the bottom row starts, for the chat's new-reply peek to sit above (ChatColumn); none
  // while the viewer is closed. The row and the composer stay up the whole time a file is open:
  // tapping a picture or video doesn't hide them.
  // The row's top is the filmstrip's while it shows, since it floats over the row.
  const rowShown = Boolean(shown && open);
  const rowTops = useRef<{ row: number | null; strip: number | null }>({ row: null, strip: null });
  const publishRowTop = useCallback(() => {
    const { row, strip } = rowTops.current;
    notePhoneViewerRowTop(row === null ? null : strip === null ? row : Math.min(row, strip));
  }, []);
  const noteRowTop = useCallback((r: { y: number }) => {
    rowTops.current.row = r.y;
    publishRowTop();
  }, [publishRowTop]);
  const noteStripTop = useCallback((r: { y: number }) => {
    rowTops.current.strip = r.y;
    publishRowTop();
  }, [publishRowTop]);
  useEffect(() => {
    if (rowShown) return;
    rowTops.current = { row: null, strip: null };
    notePhoneViewerRowTop(null);
  }, [rowShown]);
  useEffect(() => () => notePhoneViewerRowTop(null), []);

  const { detail: meta } = useViewerItem(shown?.id ?? null);
  const { items: siblings, index: siblingIndex, sets: siblingSets, set: siblingSet } = useViewerSiblings(shown?.id ?? "", shown?.kind ?? "text");
  const hasSiblings = siblingIndex !== -1 && siblings.length > 1;
  const stripShown = stripOpen && hasSiblings;
  useEffect(() => {
    if (stripShown || rowTops.current.strip === null) return;
    rowTops.current.strip = null;
    publishRowTop();
  }, [stripShown, publishRowTop]);
  // A pull down on the page: away from full screen (the backdrop and row go), and until it is home or gone.
  const [pulled, setPulled] = useState({ away: false, uncovered: false });
  const onPulled = useCallback((next: { away: boolean; uncovered: boolean }) => setPulled((was) => (was.away === next.away && was.uncovered === next.uncovered ? was : next)), []);

  // Collapse filmstrip and options menu whenever the viewer closes so every open starts completely uncluttered.
  useEffect(() => {
    if (!open) {
      setStripOpen(false);
      setMenuOpen(false);
    }
  }, [open]);

  useEffect(() => {
    setStatus(null);
    setMenuOpen(false);
  }, [shown?.id]);

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(null), 2200);
    return () => clearTimeout(timer);
  }, [status]);

  const placed = bodies;
  const dockedBodies = useMemo<PagerBody[]>(() => placed.filter((body) => body.surface === DOCKED).map((body) => ({ item: body.item, active: body.active })), [placed]);
  // The row rides the chat's composer (painted over the viewer from ChatColumn), whatever its height
  // (several lines, attachments, cards above it), with the same keyboard lift.
  const barBase = phoneBottomBarBase(safeBottom);
  const reach = usePhoneComposerReach();
  const composerHasAbove = usePhoneComposerHasAbove();
  // Once the composer has laid out, the row stands on its drawn top edge (the cards above the pill,
  // else the pill's glass), which the engine reads every frame as the composer glides; before
  // that, on its measured reach.
  const rowAnchor = reach > 0 ? (composerHasAbove ? PHONE_COMPOSER_ABOVE_ID : COMPOSER_GLASS_ID) : null;
  const composerTop = barBase + (reach > 0 ? reach : COMPOSER_PILL_H + 10);
  const rowBottom = composerTop + ROW_GAP;
  // Top is completely free of chrome — inset only clears the status bar cleanly.
  const topInset = safeTop + 8;
  // Bottom clears the tab bar, the composer, the 3-piece row (and the filmstrip when open).
  const bottomInset = rowBottom + BAR_CONTROL_H + (stripShown ? 84 : 20);
  // Media (images/videos) fit cleanly above the resting 3-piece row with 10 pt breathing room so 100% is visible by default.
  const mediaBottom = rowBottom + BAR_CONTROL_H + 10;
  const viewerInsets = useMemo(
    () => ({ top: topInset, bottom: bottomInset, safeTop, mediaBottom, keyboardBase: barBase }),
    [topInset, bottomInset, safeTop, mediaBottom, barBase],
  );
  const nativeScrollFeather = Boolean(shown && shown.kind !== "image" && shown.kind !== "video" && shown.kind !== "canvas" && shown.kind !== "url" && safeTop > 0);
  const featherH = safeTop + 12;

  // A tap on the filename also sends drag start/end. Until there is actual
  // travel, keep the opaque viewer covering the chat: waking the timeline and
  // its three glass controls for a zero-distance snap-back costs the whole bloom.
  const pullMoved = useRef(false);
  const onPull = useCallback((d: DragEvent) => {
    if (d.phase === "start") {
      pullMoved.current = false;
      return;
    }
    if (d.phase === "end" || d.phase === "cancel") {
      if (!pullMoved.current && d.dy <= DISMISS_PULL) return;
      pullMoved.current = false;
      setPull(null);
      if (d.dy > DISMISS_PULL) {
        fileViewer.close();
        return;
      }
      setSettling(true);
      return;
    }
    if (!pullMoved.current && Math.abs(d.dy) < 3) return;
    pullMoved.current = true;
    setPull(d.dy > 0 ? d.dy : d.dy * 0.14);
  }, []);

  const toggleStrip = useCallback(() => {
    setMenuOpen(false);
    setStripOpen((v) => !v);
  }, []);

  const setOptionsMenu = useCallback((next: boolean) => {
    if (next) setStripOpen(false);
    setMenuOpen(next);
  }, []);

  const dragging = pull !== null;
  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => setSettling(false), (SNAP_BACK.dur + 0.05) * 1000);
    return () => clearTimeout(timer);
  }, [settling]);
  const corner = dragging && pull > 2 ? Math.min(34, pull * 0.45) : 0;
  // The viewer opens at y=0 with opaque background and instant presence, so it covers the screen
  // immediately on frame 0 (no 150 ms window drawing chat + top-bar glass underneath it).
  const covers = open && !dragging && !settling && !pulled.uncovered;
  useLayoutEffect(() => setPhoneViewerCovers(covers), [covers]);
  useEffect(() => () => setPhoneViewerCovers(false), []);
  const flashStatus = useCallback((msg: string) => setStatus(msg), []);

  return (
    <col
      id="file-viewer-docked"
      role="dialog"
      label={shown?.title}
      fixed
      inset={0}
      y={pull ?? 0}
      motion={dragging ? undefined : settling ? SNAP_BACK : INSTANT}
      instant={dragging || justOpened}
      enter={NO_PRESENCE}
      exit={NO_PRESENCE}
      raise={VIEWER_RAISE}
      // The pager already paints the full backdrop and thins it on a pull.
      radius={corner}
      clip={corner}
      shadows={dragging ? [{ y: -4, blur: 28, color: alpha(fixed.black, 0.24) }] : undefined}
      hidden={!open}
      inert={!open}
      onPress={NOTHING}
      onContextMenu={shown ? (at) => onContextMenu(shown.id, at) : undefined}
    >
      {/* 1. Edge-to-edge full-screen content canvas (top of viewport stays 100% clear of floating pills). */}
      <ViewerInsetsContext.Provider value={viewerInsets}>
        <PhoneViewerPager
          shownId={shownId}
          kind={shown?.kind}
          bodies={dockedBodies}
          siblings={siblings}
          background={t.c.background}
          renderBody={renderDockedBody}
          onPaged={setPagedTo}
          onDismiss={closeViewer}
          onPulled={onPulled}
        />
      </ViewerInsetsContext.Provider>

      {/* 1b. Whisper-soft status-bar-only feather on native scrollable documents (never on photos or WebViews). */}
      {nativeScrollFeather ? (
        <box
          absolute={{ left: 0, top: 0, right: 0 }}
          h={featherH}
          raise={CHROME_RAISE - 1}
          enter={NO_PRESENCE}
          exit={NO_PRESENCE}
          inert
          gradient={{ angle: 180, stops: [[0, t.c.background], [0.5, alpha(t.c.background, 0.84)], [1, alpha(t.c.background, 0)]] }}
        />
      ) : null}

      {/* 1c. Unpainted hit-catcher when the options menu is open so tapping over WKWebView dismisses the menu
          without adding a webCuts mask (no fill/border/fx => paints() is false, keeping the HTML page fully visible). */}
      {shown && open && menuOpen ? (
        <box
          id="phone-viewer-menu-scrim"
          enter={NO_PRESENCE}
          exit={NO_PRESENCE}
          absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
          raise={layer.menu - 1}
          onPress={() => setMenuOpen(false)}
        />
      ) : null}

      {/* 2. Bottom floating Liquid Glass thumb-zone stack above the persistent bottom tab bar: on-demand filmstrip + 3-element row + full-width composer. */}
      {shown && open ? (
        // Three layers. The outer rides the keyboard and takes no spring, so the lift lands in the
        // frame the engine computes it (on an element with `motion` every prop change, the
        // keyboard's per-frame `y` too, eases on it: the row trailed the keyboard). The middle
        // stands on the chat composer's drawn top edge (`rowAnchor`), placed by the engine every
        // frame, so as the composer glides (lines, dictation, cards) the row rides that edge
        // frame for frame; an anchored box keeps 8 pt inside the window, so it is 16 pt narrower
        // and its content reaches back out. Until the composer has laid out it stands `rowBottom`
        // over the outer, a zero-height line (a frame springs against its parent's top, and a
        // parent that grew from its bottom would move that top at once). The inner fades the row
        // on a pull; the filmstrip stands over it in a slot of its own and only it moves.
        <col
          id="phone-viewer-bottom-stack"
          absolute={{ left: 0, right: 0, bottom: 0 }}
          h={0}
          justify="end"
          keyboard={{ lift: barBase }}
          raise={CHROME_RAISE}
          enter={NO_PRESENCE}
          exit={NO_PRESENCE}
        >
        <col
          w={rowAnchor ? geo.viewportWidth - 16 : "full"}
          shrink={false}
          pb={rowAnchor ? 0 : rowBottom}
          anchor={rowAnchor ? { to: rowAnchor, side: "top", align: "center", gap: ROW_GAP } : undefined}
          motion={rowAnchor ? undefined : justOpened ? INSTANT : CHAT_GLIDE}
        >
        <col
          w={rowAnchor ? geo.viewportWidth : "full"}
          ml={rowAnchor ? -8 : undefined}
          motion={justOpened ? INSTANT : { dur: 0.22, bounce: 0 }}
          opacity={pulled.away ? 0 : 1}
          inert={pulled.away}
          onLayout={noteRowTop}
        >
          {/* The filmstrip floats over the row, out of its layout: in the column it pushed the row
              down a strip's height in the frame it came or went, and the row sprang back (the
              column's spring), so the row and the composer under it seemed to move with it. It stands
              on a zero-height line at the row's top that never moves, so it rises and fades in, and
              fades out, in place (a slot sized to it would drop the leaving strip onto the row). */}
          <col absolute={STRIP_SLOT} h={0} justify="end" align="center">
            {stripShown ? <FloatingFilmstrip item={shown} items={siblings} index={siblingIndex} sets={siblingSets} set={siblingSet} viewportWidth={geo.viewportWidth} onLayout={noteStripTop} /> : null}
          </col>
          <FloatingThumbBar
            item={shown}
            viewportWidth={geo.viewportWidth}
            status={status}
            meta={meta}
            hasSiblings={hasSiblings}
            stripOpen={stripShown}
            menuOpen={menuOpen}
            onToggleStrip={toggleStrip}
            onSetMenuOpen={setOptionsMenu}
            onPull={onPull}
            onClose={() => fileViewer.close()}
            onStatus={flashStatus}
          />
        </col>
        </col>
        </col>
      ) : null}
    </col>
  );
}
