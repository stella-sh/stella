import { memo, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { useSocialAvailable } from "../../../desktop-rune/ui/features/messages/social-source";
import { PHONE_BOTTOM_BAR_ROW, phoneBottomBarBase, phoneBottomBarPad, setChatCovered, setPhoneComposerRoom, setPhoneSafeBottom, setPhoneSafeTop, usePhoneChatScrollId, usePhoneViewerCovers } from "../../../desktop-rune/ui/shell/phone";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import { useT } from "@/shared/i18n";
import { Icon, RetainedSurface } from "../../../desktop-rune/ui/kit";
import { alpha, useTokens } from "../../../desktop-rune/ui/theme";
import { TopInsetContext } from "../../../desktop-rune/ui/shell/top-inset";
import { elementPortal } from "../../../desktop-rune/host/reconciler";
import { usePhoneInsets, type PhoneInsets } from "./insets";
import { PHONE_TABS, phoneNav, useDrawerOnSubpage, usePhoneNav, type PhoneDrawer, type PhoneTab } from "./nav";
import { glyph, tabIcon } from "./icons";
import { useDropUnaskedViews } from "./unasked-views";
import { GlassCircle, BRAND_TOP, BRAND_ROW, TEXT, useRn } from "./kit";
import { StatusPill } from "./StatusPill";
import { useCallStage, useIncomingConversation } from "./calls/controller";
import { PhoneCallLayer } from "./calls/PhoneCallLayer";
import { PhoneVoiceScreen } from "./voice/VoiceScreen";
import { DRAWER_RADIUS, DRAWER_SCALE, drawerTravel, held, PAGE_RADIUS, pageBlurTracks, pageTracks, PANEL_DIM, panelBlurTracks, revealTracks, sideOf, signOf, setStageBackground, blurMaterial, stageFollow, useDrawerHost, useStage, useWindowSize, veilTrack, type Stage, type StageTracks } from "./stage";
import { SettingsPanel } from "./SettingsPanel";
import { ConversationsPanel } from "./messages/ConversationsPanel";
import { ConversationSheetLayer, PeopleTitle } from "./messages/PeopleTitle";
import { MessagesBadgeSync, UnreadBadge, useMessagesUnread } from "./messages/unread";
import { usePeopleConversationId } from "./messages/state";
import { useSavedValuesSync } from "../saved-values/saved-values";
import { useHomeWidgetSync } from "./home-widget";
import { usePhoneConversationPlaceSync } from "./chat-settings/destination";
import { usePhoneFocusOpen } from "./ConversationFocus";
import { SchedulePage } from "./pages/SchedulePage";
import { AppsPage } from "./pages/AppsPage";
import { FilesPage } from "./pages/FilesPage";
import { topBarOverride, useTopBarOverride } from "./topbar-override";
import { FilesTopBarAccessory } from "./pages/files/top-bar";
import { MiniPlayer, useMiniPlayerSpace } from "./MiniPlayer";

// The phone's navigation over the shared Stella UI, in place of the desktop's top bar (the phone
// build swaps `ui/shell/ShellTopBarFull` for this), laid out as packages/mobile's main layout:
// round glass buttons at the top (Messages, the conversations list, at the start; settings at the end) around Stella's
// status pill or the tab's title, the icon-only bottom bar (Chat, Schedule, Apps, Files), the tab
// pages and the two drawers that wait behind the page (DrawerStage; PhoneRoot moves the page aside).
// Files and Stella Views open in the shared full-bleed viewer (desktop-rune PhoneFullscreenViewer).

export { PHONE_TOPBAR_H } from "../../../desktop-rune/ui/shell/metrics";
import { PHONE_TOPBAR_H } from "../../../desktop-rune/ui/shell/metrics";
const BUTTON = 44;
const EDGE = 10;
const BAR_ROW = PHONE_BOTTOM_BAR_ROW;
const BAR_MAX_W = 480;
const BAR_FADE = 10;
const PILL_W = 62;
const PILL_H = 38;
const SHEET_RAISE = 40;
/** Above tab pages (40), top bar (41) and the full-bleed viewer of files and views (44/45/46), below dialogs (50) and drawer veil (60). */
const BOTTOM_BAR_RAISE = 48;
/** How much of the status bar the top taper keeps solid, so the clock and status icons always read. */
const TAPER_SOLID = 0.7;
/** How far past the status bar the taper's fade ends: just into the top of the button row's glass. */
const TAPER_PAST_STATUS = 4;
/** How far under the top bar's buttons its tap shield reaches over the chat. */
const TOPBAR_SHIELD_BELOW = 6;
/** The floating chevron that a drawer's button becomes: over the page's veil (PhoneRoot) and its chrome. */
const CHEVRON_RAISE = 64;

/** The bar's padding under its row, over the home indicator (the RN app's `bottomBarPadding`). */
export const barPad = phoneBottomBarPad;
/** What a page keeps free at its bottom for the bar. */
export const barBase = (i: PhoneInsets) => phoneBottomBarBase(i.bottom);
/** useTabBottomInset: a tab page's free space at its bottom (the bar and 10 pt over it). */
export const tabBottomInset = (i: PhoneInsets) => barBase(i) + 10;
/** Kept clear between the top bar (or the mini player under it) and the tallest composer stack. */
const COMPOSER_ROOM_GAP = 8;

const TITLE_KEYS: Record<Exclude<PhoneTab, "chat">, string> = { schedule: "mobile.activityHub.tabs.schedule", apps: "mobile.nav.apps", files: "mobile.activityHub.tabs.files" };

/** packages/mobile's topBarFade: the bar is gone by 22 % of the drawer's progress, and back from there as it shuts. */
const TOPBAR_FADE = held([[0, 1], [0.22, 0]]);

function TopBar({ width, insets, tab, shown, st }: { width: number; insets: PhoneInsets; tab: PhoneTab; shown: PhoneDrawer; st: Stage }) {
  const c = useRn();
  const tr = useT();
  const lane = Math.max(0, width - 2 * (EDGE + BUTTON + 8));
  const live = shown !== null;
  const o = useTopBarOverride(tab);
  const h = insets.top + PHONE_TOPBAR_H;
  const topStage = useMemo(() => {
    const base = stageFollow(st, 0, h);
    return { stage: { ...base.stage, opacity: TOPBAR_FADE }, origin: base.origin };
  }, [st.travel, st.size.h, h]);
  // The drawer's own button is handed off to its floating chevron (RN's `handedOff`).
  const handed = (side: Exclude<PhoneDrawer, null>) => ({ opacity: shown === side ? 0 : 1, motion: INSTANT, fadeThrough: true });
  // Under the full-bleed viewer nothing of the bar shows, so its glass isn't drawn either.
  const covered = usePhoneViewerCovers();
  // A focus on one message or agent floats its panel over the bar; the bar's round buttons would
  // only peek out above the panel's top edge.
  const chatScrollId = usePhoneChatScrollId();
  const focused = usePhoneFocusOpen();
  const people = usePeopleConversationId();
  const ringing = useIncomingConversation();
  const unread = useMessagesUnread();
  // People who can't use Messages (signed out, a trial, self-host) keep the phone as it was: no Messages button.
  const messagesAvailable = useSocialAvailable();
  // RN's top bar sits in the page: it rides the page's slide and shrink and fades on the drawer's
  // progress, every piece together. Faded through rather than as one layer, so each button's
  // glass fades with its glyph (a layer has no scene behind it for the glass to read, and the
  // glass came back only once the fade had landed).
  return (
    <box id="phone-topbar" fixed absolute={{ left: 0, right: 0, top: 0 }} h={h} raise={SHEET_RAISE + 1} stage={topStage.stage} origin={topStage.origin} motion={INSTANT} fadeThrough hidden={covered || focused || !!ringing} inert={live}>
      {/* Over the chat the bar is a tap shield, from the screen's top edge to just under its
          buttons: a tap beside or above them (the status bar, the gaps around Stella's status)
          is a finger that missed them, so it lands on nothing instead of on a message under the
          glass, while a drag from there still scrolls the chat. The buttons take their own. */}
      {tab === "chat" ? <box id="phone-topbar-shield" absolute={{ left: 0, right: 0, top: 0, bottom: -TOPBAR_SHIELD_BELOW }} onPress={noop} wheelScrolls={chatScrollId} /> : null}
      <row absolute={{ left: EDGE + BUTTON + 8, right: EDGE + BUTTON + 8, bottom: 0 }} h={BUTTON} center>
        {tab === "chat" && people ? (
          <PeopleTitle conversationId={people} maxWidth={lane} />
        ) : tab === "chat" ? (
          <StatusPill maxWidth={lane} paused={covered || focused || live} />
        ) : (
          <text role="heading" {...TEXT.topTitle} color={c.text} maxLines={1}>
            {o.title ?? tr(TITLE_KEYS[tab])}
          </text>
        )}
      </row>
      <box absolute={{ left: EDGE, bottom: 0 }} {...handed("conversations")}>
        {o.back ? (
          <GlassCircle id="phone-topbar-back" icon={glyph("chevron-left")} iconSize={20} label={o.back.label} onPress={o.back.onPress} />
        ) : !messagesAvailable ? null : (
          <box>
            <GlassCircle id="phone-messages-button" icon={glyph("bubbles")} iconSize={21} label={unread > 0 ? tr("messages.phone.openListUnread", { count: unread }) : tr("messages.phone.openList")} onPress={() => phoneNav.openDrawer("conversations")} />
            <UnreadBadge count={unread} />
          </box>
        )}
      </box>
      {tab === "files" ? (
        <row absolute={{ right: EDGE + BUTTON + 8, bottom: 0 }} h={BUTTON} align="center">
          <FilesTopBarAccessory />
        </row>
      ) : null}
      <box absolute={{ right: EDGE, bottom: 0 }} {...handed("settings")}>
        <GlassCircle id="phone-settings-button" icon={glyph("gear")} iconSize={20} label={tr("messages.phone.settings")} onPress={() => phoneNav.openDrawer("settings")} />
      </box>
    </box>
  );
}

/** A short fade at the very top of the chat, behind the status bar: solid behind the clock and
 * status icons so they always read, gone by the top of the button row. The chat stays visible
 * behind and between the floating buttons and Stella's status, whose glass carries them. */
function TopTaper({ insets, tab, st }: { insets: PhoneInsets; tab: PhoneTab; st: Stage }) {
  const bg = useTokens().c.background;
  const solid = Math.round(insets.top * TAPER_SOLID);
  const h = insets.top + TAPER_PAST_STATUS;
  const fade = h - solid;
  // Eased (1 - smoothstep) rather than linear, so the fade has no visible edge where it starts.
  const at = (f: number): [number, string] => [(solid + fade * f) / h, alpha(bg, 1 - f * f * (3 - 2 * f))];
  const covered = usePhoneViewerCovers();
  const follow = useMemo(() => stageFollow(st, 0, h), [st.travel, st.size.h, h]);
  return <box id="phone-top-taper" fixed absolute={{ left: 0, top: 0, right: 0 }} h={h} {...follow} raise={SHEET_RAISE - 1} motion={INSTANT} hidden={tab !== "chat" || covered || insets.top <= 0} inert gradient={{ angle: 180, stops: [[0, bg], at(0), at(1 / 3), at(2 / 3), at(1)] }} />;
}

function BottomBar({ insets, tab, st }: { insets: PhoneInsets; tab: PhoneTab; st: Stage }) {
  const t = useTokens();
  const tr = useT();
  const pad = barPad(insets.bottom);
  const bg = t.c.background;
  const pill = alpha(t.c.textStrong, t.dark ? 0.12 : 0.07);
  const labels: Record<PhoneTab, string> = { chat: tr("mobile.nav.chat"), schedule: tr("mobile.activityHub.tabs.schedule"), apps: tr("mobile.nav.apps"), files: tr("mobile.activityHub.tabs.files") };
  const follow = useMemo(() => stageFollow(st, st.size.h - (BAR_ROW + pad), BAR_ROW + pad), [st.travel, st.size.h, pad]);
  // The React Native app's bar: flush with the bottom edge over the app's own background,
  // which fades in over its top 10 points; no glass. The dock rides the drawer's stage on every
  // frame like the top bar, so it takes no spring of its own (a `motion` here springs the stage's
  // transform too, and the bar trailed the page as a drawer shut).
  return (
    <col id="phone-bottom-bar-dock" fixed absolute={{ left: 0, right: 0, bottom: 0 }} h={BAR_ROW + pad} {...follow} raise={BOTTOM_BAR_RAISE} motion={INSTANT} fadeThrough keyboard={{ fade: BAR_ROW + pad }} inert={insets.keyboard > 0}>
      <col id="phone-bottom-bar-fill" w="full" h="full" pb={pad} gradient={{ angle: 180, stops: [[0, alpha(bg, 0)], [BAR_FADE / (BAR_ROW + pad), bg], [1, bg]] }}>
      <row id="phone-bottom-bar" role="tablist" w="full" maxW={BAR_MAX_W} selfAlign="center" h={BAR_ROW} px={34} align="center" justify="center" instant>
        {PHONE_TABS.map((id) => {
          const on = id === tab;
          return (
            <box key={id} grow={1} h="full" center>
              <box
                id={`phone-tab-${id}`}
                role="tab"
                selected={on}
                label={labels[id]}
                focusable
                w={PILL_W}
                h={PILL_H}
                center
                onPress={() => switchTab(tab, id)}
                pressFill={alpha(t.c.foreground, t.dark ? 0.08 : 0.05)}
              >
                {on ? <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={PILL_H / 2} fill={pill} /> : null}
                <Icon icon={tabIcon(id, on)} size={21} color={on ? t.c.textStrong : alpha(t.c.textWeak, t.dark ? 0.9 : 0.85)} />
              </box>
            </box>
          );
        })}
      </row>
      </col>
    </col>
  );
}

/** The file or view each tab had open when it was left, open again when it is come back to. */
const openOnReturn = new Map<PhoneTab, string>();

function switchTab(from: PhoneTab, to: PhoneTab) {
  const open = fileViewer.getSnapshot().fileId;
  if (from === to) {
    // The tab you are on: closes what is open over it, else back to the tab's start.
    if (open) fileViewer.close();
    else topBarOverride.reset(to);
    return;
  }
  if (open) {
    openOnReturn.set(from, open);
    fileViewer.close();
  } else openOnReturn.delete(from);
  phoneNav.selectTab(to);
  const back = openOnReturn.get(to);
  if (back) {
    openOnReturn.delete(to);
    fileViewer.open(back);
  }
}

/** The tab pages over the chat, each kept once visited (as the desktop's sidebar sections are), laid
 * out as packages/mobile's MainDetailSurface: under the top bar, 24 pt from the sides. */
function TabPages({ insets, tab, st }: { insets: PhoneInsets; tab: PhoneTab; st: Stage }) {
  const t = useTokens();
  const [visited, setVisited] = useState<ReadonlySet<PhoneTab>>(() => new Set([tab]));
  useEffect(() => setVisited((v) => (v.has(tab) ? v : new Set([...v, tab]))), [tab]);
  // A docked sound or video's bar sits under the top bar's buttons: the page starts below it.
  const top = insets.top + PHONE_TOPBAR_H + 4 + useMiniPlayerSpace();
  const bottom = tabBottomInset(insets);
  const covered = usePhoneViewerCovers();
  const follow = useMemo(() => {
    const base = stageFollow(st, 0, st.size.h);
    return { ...base, stage: { ...base.stage, radius: PAGE_RADIUS } };
  }, [st.travel, st.size.h]);
  const page = (id: Exclude<PhoneTab, "chat">, body: ReactNode) =>
    visited.has(id) ? (
      <RetainedSurface id={`phone-page-${id}`} active={tab === id} layered>
        <col w="full" h="full" pt={top} pl={insets.left} pr={insets.right}>
          {body}
        </col>
      </RetainedSurface>
    ) : null;
  return (
    <col id="phone-tab-pages" fixed inset={0} {...follow} clip={st.live ? 0 : undefined} raise={SHEET_RAISE} motion={INSTANT} fill={t.c.background} hidden={tab === "chat" || covered}>
      <TopInsetContext.Provider value={top}>
        {page("schedule", <SchedulePage active={tab === "schedule"} bottom={bottom} />)}
        {page("apps", <AppsPage active={tab === "apps"} bottom={bottom} />)}
        {page("files", <FilesPage active={tab === "files"} bottom={bottom} />)}
      </TopInsetContext.Provider>
    </col>
  );
}

/**
 * One drawer, behind the page: it fades in, sharpens out of a blur and grows from 0.95 as the
 * page moves aside (DrawerPanel). A finger dragging it toward the page pulls it shut.
 */
function DrawerPanel({ side, width, insets, children }: { side: Exclude<PhoneDrawer, null>; width: number; insets: PhoneInsets; children: ReactNode }) {
  const { drawer, shown } = usePhoneNav();
  const size = useWindowSize();
  const travel = drawerTravel(size.w);
  const ours = shown === side;
  const open = drawer === side;
  const sign = signOf(side);
  const t = useTokens();
  const reveal = useMemo(() => revealTracks(sign, travel, size.w, t.dark), [sign, travel, size.w, t.dark]);
  const bg = t.c.background;
  const focus = useMemo(() => panelBlurTracks(t.dark), [t.dark]);
  const m = blurMaterial(t.dark);
  const at = sideOf(side) === "start" ? { left: 0, top: 0, bottom: 0 } : { right: 0, top: 0, bottom: 0 };
  return (
    // Shown and hidden at once: an eased `hidden` would fade the whole drawer in a layer of its own.
    <box id={`phone-drawer-${sideOf(side)}-reveal`} absolute={at} w={width} clip={0} stage={reveal.frame} motion={INSTANT} hidden={!ours}>
      <col
        id={`phone-drawer-${sideOf(side)}`}
        role="dialog"
        absolute={{ left: 0, top: 0, bottom: 0 }}
        w={width}
        stage={reveal.panel}
        motion={INSTANT}
        inert={!open}
        // RN's close pan, alongside the drawer's own scroll: a finger moving toward the page (away
        // from the far edge) pulls it shut, ahead of the scroll view under it.
        edgeDrag={open ? (sideOf(side) === "start" ? { right: size.w } : { left: size.w }) : undefined}
        stageDrag="close"
        onEdgeDrag={open ? noop : undefined}
      >
        <col w="full" h="full" pl={sideOf(side) === "start" ? insets.left : 0} pr={sideOf(side) === "end" ? insets.right : 0}>
          {children}
        </col>
        {/* packages/mobile's SidebarTopFade: the background solid under the status bar, fading out 14 pt below it. */}
        <box absolute={{ left: 0, top: 0, right: 0 }} h={insets.top + 14} inert gradient={{ angle: 180, stops: [[0, bg], [insets.top / (insets.top + 14), bg], [1, alpha(bg, 0)]] }} />
        {/* DrawerPanel's focus blur: the drawer starts blurred in the theme's material (BlurView at
            intensity 34) and sharpens as it opens, gone from 97 %; then its fade in from the background. */}
        <box id={`phone-drawer-${sideOf(side)}-blur`} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} backdropBlur={m.sigma * 0.34} fill={m.tint} stage={focus} hidden={!ours} inert />
        <box id={`phone-drawer-${sideOf(side)}-dim`} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={bg} stage={PANEL_DIM} hidden={!ours} inert />
      </col>
    </box>
  );
}

const noop = () => {};
const INSTANT = { dur: 0 };

/**
 * The drawer's button, handed off from the top bar as the drawer opens (DrawerStage's
 * FloatingChevron): it rides with the page while it rises to the drawer's title row, and its glyph
 * turns from the account or settings icon into the chevron that closes the drawer.
 */
function FloatingChevron({ side, insets }: { side: Exclude<PhoneDrawer, null>; insets: PhoneInsets }) {
  const t = useTokens();
  const tr = useT();
  const { drawer, shown } = usePhoneNav();
  // An inner page of the drawer brings its own back control: the chevron steps aside meanwhile.
  const sub = useDrawerOnSubpage(side);
  const size = useWindowSize();
  const travel = drawerTravel(size.w);
  const ours = shown === side;
  const open = drawer === side;
  const sign = signOf(side);
  const left = sideOf(side) === "start" ? EDGE : size.w - EDGE - BUTTON;
  const top = insets.top + PHONE_TOPBAR_H - BUTTON;
  const cx = left + BUTTON / 2;
  const cy = top + BUTTON / 2;
  const openCenterY = insets.top + BRAND_TOP + BRAND_ROW / 2;
  // At progress v the page's scale is s = 1 - (1 - 0.9) v; the button rides the page's slide and
  // shrink about the window's centre, and rises to the drawer's title row: both linear in v.
  const settle = openCenterY - cy - (cy - size.h / 2) * (DRAWER_SCALE - 1);
  const k = DRAWER_SCALE - 1;
  const ride = useMemo<StageTracks>(() => ({ x: [[0, 0], [1, (cx - size.w / 2) * k + sign * travel]], y: [[0, 0], [1, (cy - size.h / 2) * k + settle]] }), [cx, cy, size.w, size.h, k, sign, travel, settle]);
  const rest = side === "conversations" ? glyph("bubbles") : glyph("gear");
  const turn = (sign * Math.PI) / 2;
  // Rotate the icon glyphs directly (icon_rotation) instead of wrapping in rotated boxes: avoids
  // two 192×192 Rgba16Float isolated layer passes every frame of the drawer swipe.
  const iconInset = (BUTTON - 20) / 2;
  const chevStage = useMemo<StageTracks>(() => ({ rotate: held([[0, turn], [1, 0]]), opacity: held([[0.05, 0], [0.4, 1]]) }), [turn]);
  const restStage = useMemo<StageTracks>(() => ({ rotate: held([[0, 0], [1, -turn]]), opacity: held([[0, 1], [0.3, 0]]) }), [turn]);
  return (
    <box
      id={`phone-drawer-${sideOf(side)}-chevron`}
      absolute={{ left, top }}
      // Fixed, over the page's veil and its chrome (fixed too), which it rides with.
      fixed
      raise={CHEVRON_RAISE}
      stage={ride}
      motion={INSTANT}
      hidden={!ours}
      inert={!open}
    >
      <box opacity={sub ? 0 : 1} scale={sub ? 0.86 : 1} motion={{ dur: 0.18, bounce: 0 }} inert={sub}>
      <GlassCircle id={`phone-drawer-${sideOf(side)}-chevron-button`} label={open ? tr("mobile.common.back") : side === "conversations" ? tr("messages.title") : tr("messages.phone.settings")} onPress={() => phoneNav.closeDrawer()}>
        <Icon icon={glyph(sideOf(side) === "start" ? "chevron-left" : "chevron-right")} size={20} color={t.c.textStrong} absolute={{ left: iconInset, top: iconInset }} stage={chevStage} motion={INSTANT} />
        <Icon icon={rest} size={20} color={t.c.textStrong} absolute={{ left: iconInset, top: iconInset }} stage={restStage} motion={INSTANT} />
      </GlassCircle>
      </box>
    </box>
  );
}

/** Keeps this phone's place among the devices holding the account's saved logins, while the app runs (packages/mobile mounts it in its root). */
function SavedValuesSync() {
  useSavedValuesSync();
  return null;
}

/** Keeps the phone's "Where Stella works" on where the open chat runs, as picked on any device. */
function ConversationPlaceSync() {
  usePhoneConversationPlaceSync();
  return null;
}

/** Keeps the Home Screen widget on the computer the phone uses and whether it's reachable. */
function HomeWidgetSync() {
  useHomeWidgetSync();
  return null;
}

/** Both drawers and their chevrons, rendered into PhoneRoot's drawer host behind the page. */
function Drawers({ insets }: { insets: PhoneInsets }) {
  const size = useWindowSize();
  const width = drawerTravel(size.w);
  const { drawer, shown } = usePhoneNav();
  return (
    <>
      <SavedValuesSync />
      <ConversationPlaceSync />
      <HomeWidgetSync />
      <MessagesBadgeSync />
      <DrawerPanel side="conversations" width={width} insets={insets}>
        <ConversationsPanel showing={shown === "conversations"} open={drawer === "conversations"} width={width} insets={insets} />
      </DrawerPanel>
      <DrawerPanel side="settings" width={width} insets={insets}>
        <SettingsPanel showing={shown === "settings"} open={drawer === "settings"} width={width} insets={insets} />
      </DrawerPanel>
      <FloatingChevron side="conversations" insets={insets} />
      <FloatingChevron side="settings" insets={insets} />
    </>
  );
}

/** Paints over the page and its chrome (the bars, the tab pages) while a drawer is out (DrawerStage's veil). */
const VEIL_RAISE = 60;
const STRIP_VEIL = 0.9;

/** The page's rounded corners (DrawerStage's borderRadius), drawn at this radius and scaled with the stage's. */
const CORNER = DRAWER_RADIUS;
const CORNER_SCALE = held([[0, 0], [0.12, 1]]);
const CORNERS = [
  { key: "tl", at: { left: 0, top: 0 }, origin: [0, 0], d: `M0 0H${CORNER}A${CORNER} ${CORNER} 0 0 0 0 ${CORNER}Z` },
  { key: "tr", at: { right: 0, top: 0 }, origin: [1, 0], d: `M${CORNER} 0V${CORNER}A${CORNER} ${CORNER} 0 0 0 0 0Z` },
  { key: "bl", at: { left: 0, bottom: 0 }, origin: [0, 1], d: `M0 ${CORNER}V0A${CORNER} ${CORNER} 0 0 0 ${CORNER} ${CORNER}Z` },
  { key: "br", at: { right: 0, bottom: 0 }, origin: [1, 1], d: `M${CORNER} ${CORNER}H0A${CORNER} ${CORNER} 0 0 0 ${CORNER} 0Z` },
] as const;

/**
 * The page's corners rounded as it moves aside: the background painted over each corner outside
 * its arc, riding the page (fixed, over its bars too, as RN's stage rounds the whole page), under
 * the veil. Clipping the page round instead would draw it into a window-sized layer every frame.
 */
function PageCorners({ travel, bg, dark, hidden }: { travel: number; bg: string; dark: boolean; hidden: boolean }) {
  const ride = useMemo(() => pageTracks(travel), [travel]);
  // What shows behind a corner is the drawer: the background under its blur's tint.
  const tint = useMemo(() => ({ scale: CORNER_SCALE, opacity: panelBlurTracks(dark).tint }), [dark]);
  const m = blurMaterial(dark);
  return (
    <col id="phone-stage-corners" fixed inset={0} raise={VEIL_RAISE - 1} stage={ride} motion={INSTANT} hidden={hidden} inert>
      {CORNERS.map((c) => (
        <vector key={c.key} absolute={c.at} w={CORNER} h={CORNER} viewBox={[CORNER, CORNER]} paths={[{ d: c.d, fill: bg }]} origin={[c.origin[0], c.origin[1]]} stage={{ scale: CORNER_SCALE }} inert />
      ))}
      {CORNERS.map((c) => (
        <vector key={`${c.key}-tint`} absolute={c.at} w={CORNER} h={CORNER} viewBox={[CORNER, CORNER]} paths={[{ d: c.d, fill: m.tint }]} origin={[c.origin[0], c.origin[1]]} stage={tint} inert />
      ))}
    </col>
  );
}

/** The page's veil: the app's background over the page as it moves aside, which a tap or a drag on closes the drawer from. Fixed, so it carries the page's transform itself. */
function StageVeil({ st }: { st: Stage }) {
  const t = useTokens();
  const bg = t.c.background;
  const page = useMemo(() => ({ ...pageTracks(st.travel), radius: PAGE_RADIUS }), [st.travel]);
  const blur = useMemo(() => ({ ...page, ...pageBlurTracks(t.dark) }), [page, t.dark]);
  const m = blurMaterial(t.dark);
  const veil = useMemo(() => ({ ...page, opacity: veilTrack(STRIP_VEIL) }), [page]);
  // Always mounted, shown at once while a drawer is out: mounted by the tap or swipe that opens
  // one, each piece would enter on Rune's default fade (the corners in a layer of their own).
  const off = !st.live;
  return (
    <>
    <PageCorners travel={st.travel} bg={bg} dark={t.dark} hidden={off} />
    {/* packages/mobile's page blur (DrawerStage's AnimatedBlur under the veil, in the theme's
        material): the page and its bars blurred as they move aside, deepening on drawerBlur's curve. */}
    <box id="phone-stage-blur" fixed inset={0} raise={VEIL_RAISE} motion={INSTANT} hidden={off} stage={blur} backdropBlur={m.sigma * 0.3} fill={m.tint} inert />
    <box
      id="phone-stage-veil"
      fixed
      inset={0}
      raise={VEIL_RAISE}
      motion={INSTANT}
      hidden={off}
      stage={veil}
      fill={bg}
      onPress={st.drawer ? () => phoneNav.closeDrawer() : undefined}
      stageDrag="close"
      onDrag={st.drawer ? noop : undefined}
    />
    </>
  );
}

/** Replaces the desktop's `ShellTopBarFull` in the phone build. */
export const ShellTopBarFull = memo(function PhoneChrome(_props: { onSignIn?: () => void }) {
  const insets = usePhoneInsets();
  const { tab, shown } = usePhoneNav();
  const size = useWindowSize();
  const host = useDrawerHost();
  const st = useStage();
  const bg = useTokens().c.background;
  const focused = usePhoneFocusOpen();
  useDropUnaskedViews();
  useEffect(() => setStageBackground(bg), [bg]);
  // Don't draw the chat or mark its messages read behind an opaque page.
  const calling = useCallStage();
  useLayoutEffect(() => setChatCovered(tab !== "chat" || calling), [tab, calling]);
  useLayoutEffect(() => setPhoneSafeTop(insets.top), [insets.top]);
  useLayoutEffect(() => setPhoneSafeBottom(insets.bottom), [insets.bottom]);
  // The chat's composer stack stands on the keyboard (or the bottom bar) and may reach up to just
  // under the top bar's buttons and a docked mini player, never over them.
  const miniSpace = useMiniPlayerSpace();
  useLayoutEffect(() => {
    if (size.h <= 0) return;
    const top = insets.top + PHONE_TOPBAR_H + 4 + miniSpace + COMPOSER_ROOM_GAP;
    setPhoneComposerRoom(size.h - Math.max(insets.keyboard, barBase(insets)) - top);
  }, [size.h, insets, miniSpace]);
  return (
    <>
      <TabPages insets={insets} tab={tab} st={st} />
      <TopTaper insets={insets} tab={tab} st={st} />
      <TopBar width={size.w} insets={insets} tab={tab} shown={shown} st={st} />
      <MiniPlayer insets={insets} st={st} hidden={focused} />
      <BottomBar insets={insets} tab={tab} st={st} />
      <StageVeil st={st} />
      {host ? elementPortal(<Drawers insets={insets} />, host, "phone-drawers") : null}
      <PhoneVoiceScreen />
      <ConversationSheetLayer />
      <PhoneCallLayer />
    </>
  );
});

