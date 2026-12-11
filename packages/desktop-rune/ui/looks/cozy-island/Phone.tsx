import { memo, useEffect, useRef, type ReactNode } from "react";
import { formatNextRun } from "@stella/contracts/schedule-format";
import { isEventIdle } from "@stella/contracts/schedule-triggers";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { useUnseenNotificationCount } from "@/features/notifications/notification-store";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import type { HostElement } from "../../../host/reconciler";
import { Icon, Icons, type IconData } from "../../kit";
import type { VectorPath } from "../../rune";
import { useLocale, useT } from "../../shared/i18n";
import { useActivity } from "../../shell/workspace/ActivityParts";
import { useTokens } from "../../theme";
import { useMinute, useRecentlyDoneTasks, useUpcomingSchedules } from "../live";
import type { LookPlace, TopBarParts } from "../types";
import type { Paper } from "./palette";
import { SQUASH, kit } from "./paper";
import { BAR, PHONE, TILE_OF, barCell, barLeft, cell, phoneTop, rowsFor, setPlaceCount, usePhoneMode, usePlaceCount } from "./handset";
import { BOUNCY, poke } from "./scene/motion";

const SUN_RAYS = Array.from({ length: 8 }, (_, i) => {
  const a = (i / 8) * Math.PI * 2;
  const at = (r: number) => `${(10 + Math.cos(a) * r).toFixed(1)} ${(10 + Math.sin(a) * r).toFixed(1)}`;
  return `M${at(6.8)}L${at(8.8)}`;
}).join("");
const sun = (color: string): VectorPath[] => [
  { d: "M10 5.6a4.4 4.4 0 1 0 0.01 0Z", fill: color },
  { d: SUN_RAYS, stroke: color, strokeWidth: 1.9, cap: "round" },
];
const moon = (color: string): VectorPath[] => [{ d: "M12.6 3.2A7.2 7.2 0 1 0 16.9 13.6A5.9 5.9 0 0 1 12.6 3.2Z", fill: color }];
const TICK = "M6.4 12.6L10.4 16.4L17.6 7.9";

const LABEL_W = PHONE.tile + PHONE.gap;
const SCREEN_W = PHONE.w - PHONE.bezel * 2;
const INSET = PHONE.pad - PHONE.bezel;
const STAMPS = 5;
const TODAY_HEAD = 38;
const STAMP = 28;
const LINE_H = 20;
const STAMP_TURNS = [-0.16, 0.1, -0.06, 0.14, -0.11];

function clock(locale: string, minute: number) {
  const at = new Date(minute);
  const read = (zone: string | undefined) => {
    const parts = new Intl.DateTimeFormat(zone, { hour: "numeric", minute: "2-digit" }).formatToParts(at);
    const period = parts.find((part) => part.type === "dayPeriod")?.value ?? "";
    const time = parts
      .filter((part) => part.type !== "dayPeriod")
      .map((part) => part.value)
      .join("")
      .trim();
    return { day: new Intl.DateTimeFormat(zone, { weekday: "long", month: "short", day: "numeric" }).format(at), time, period };
  };
  try {
    return read(locale);
  } catch {
    return read(undefined);
  }
}

const GLYPHS: Record<string, IconData> = {
  "notification-bell": Icons.stella.Bell,
  "topbar-schedule-button": Icons.stella.Clock,
  "work-models-button": Icons.stella.Sparkles,
  "shell-settings-menu-trigger": Icons.stella.User,
  "shell-topbar-account-signin": Icons.stella.LogIn,
  "shell-topbar-account-settings-trigger": Icons.stella.Settings,
};

const Unseen = memo(function Unseen({ p, small }: { p: Paper; small: boolean }) {
  const unseen = useUnseenNotificationCount();
  if (unseen <= 0) return null;
  const size = small ? 14 : 20;
  return (
    <box noLook inert absolute={{ right: small ? -4 : -6, top: small ? -4 : -6 }} minW={size} h={size} px={small ? 3 : 5} radius={size / 2} center fill={p.tag} shadows={[{ x: 0, y: 0, blur: 0, spread: 2, color: p.cream }]} enter={{ scale: 0, dur: 0.5, bounce: 0.6 }}>
      <text size={small ? 9.5 : 12} lineHeight={small ? 12 : 15} weight={800} color={p.tagInk} features="'tnum' 1">
        {unseen > 9 ? "9+" : unseen}
      </text>
    </box>
  );
});

/** What one of the phone's own apps shows on its tile, in place of the top-bar button's drawing. */
export const TileFace = memo(function TileFace({ id }: { id: string }) {
  const { p } = kit(useTokens());
  const small = usePhoneMode() === "bar";
  return (
    <>
      <Icon icon={GLYPHS[id] ?? Icons.stella.Sparkles} size={small ? 18 : 27} strokeWidth={small ? 2 : 2.1} color={p.ink} />
      {id === "notification-bell" ? <Unseen p={p} small={small} /> : null}
    </>
  );
});

function AppLabel({ children, color }: { children: string; color: string }) {
  return (
    <text noLook inert absolute={{ left: -PHONE.gap / 2, top: PHONE.tile + 7 }} w={LABEL_W} size={11.5} lineHeight={15} weight={700} color={color} textAlign="center" nowrap truncate>
      {children}
    </text>
  );
}

/** The places as the first apps on the phone's screen. They sit in the conversation's own layer, so they are pinned to the window at the phone's slots. */
export function Places({ places }: { places: LookPlace[] }) {
  const t = useTokens();
  const { p, tileLips } = kit(t);
  const mode = usePhoneMode();
  const top = phoneTop();
  useEffect(() => setPlaceCount(places.length), [places.length]);
  const bar = mode === "bar";
  const size = bar ? BAR.tile : PHONE.tile;
  const radius = bar ? 11 : 18;
  return (
    <>
      {places.map((place, slot) => {
        const tile = TILE_OF[`left-rail-btn-${place.id}`] ?? slot % p.tiles.length;
        const at = bar ? { left: barLeft() + barCell(slot), top: BAR.y + BAR.pad } : { left: PHONE.x + cell(slot).left, top: top + cell(slot).top };
        const lit = place.open || place.active;
        return (
          <box key={place.id} noLook fixed absolute={at} w={size} h={size}>
            <box
              {...place.button}
              noLook
              title={bar ? place.label : undefined}
              titleSide="bottom"
              w={size}
              h={size}
              radius={radius}
              center
              fill={p.tiles[tile]}
              shadows={lit ? [{ x: 0, y: 0, blur: 0, spread: 2.5, color: p.teal }] : tileLips[tile]}
              pressScale={0.9}
              pressMotion={SQUASH}
              focusRing={{ width: 2, offset: 2, color: t.c.ring, radius }}
            >
              <Icon icon={place.icon} size={bar ? 18 : 27} strokeWidth={bar ? 2 : 2.1} color={p.ink} />
            </box>
            {bar ? null : <AppLabel color={p.ink}>{place.label}</AppLabel>}
          </box>
        );
      })}
    </>
  );
}

/** The day, the hour and the sky's own sun or moon across the top of the screen. */
const Clock = memo(function Clock({ p, dark }: { p: Paper; dark: boolean }) {
  const locale = useLocale();
  const now = clock(locale, useMinute());
  const face = useRef<HostElement | null>(null);
  const glyph = useRef<HostElement | null>(null);
  const turn = useRef(0);
  return (
    <col noLook absolute={{ left: PHONE.bezel, top: PHONE.brow, right: PHONE.bezel }} h={PHONE.head - PHONE.brow} pl={INSET} pr={INSET} pt={14} windowDrag>
      <row align="center" justify="between" h={24}>
        <text size={12.5} lineHeight={16} weight={800} tracking={0.2} color={p.inkSoft} nowrap truncate shrink minW={0}>
          {now.day}
        </text>
        <box
          id="island-status"
          noWindowDrag
          shrink={false}
          onPress={() => {
            poke(face, { scale: 0.86 });
            turn.current += Math.PI / 2;
            glyph.current?.set({ rotate: dark ? Math.sin(turn.current) * 0.5 : turn.current });
          }}
        >
          <box ref={face} w={24} h={24} radius={12} center fill={dark ? p.tiles[4] : p.tiles[0]} motion={BOUNCY}>
            <vector ref={glyph} w={18} h={18} viewBox={[20, 20]} paths={dark ? moon(p.ink) : sun(p.ink)} motion={BOUNCY} inert />
          </box>
        </box>
      </row>
      <row align="end" gap={5} mt={2} inert>
        <text size={40} lineHeight={46} weight={800} tracking={-0.6} color={p.ink} features="'tnum' 1" nowrap>
          {now.time}
        </text>
        {now.period ? (
          <text size={13} lineHeight={16} weight={800} color={p.inkSoft} mb={9} nowrap>
            {now.period}
          </text>
        ) : null}
      </row>
    </col>
  );
});

type Stamp = "done" | "inking" | "blank";

function StampSlot({ p, kind, slot }: { p: Paper; kind: Stamp; slot: number }) {
  if (kind === "done") {
    return (
      <box w={STAMP} h={STAMP} radius={STAMP / 2} center fill={p.tiles[(slot * 2 + 3) % p.tiles.length]} rotate={STAMP_TURNS[slot]} enter={{ scale: 1.6, opacity: 0, dur: 0.45, bounce: 0.55 }}>
        <vector w={22} h={22} viewBox={[24, 24]} paths={[{ d: TICK, stroke: p.ink, strokeWidth: 2.6, cap: "round" }]} />
      </box>
    );
  }
  return (
    <box w={STAMP} h={STAMP} radius={STAMP / 2} center border={kind === "inking" ? p.teal : p.stitch} borderWidth={2} borderDash={4}>
      {kind === "inking" ? <box w={8} h={8} radius={4} fill={p.teal} /> : null}
    </box>
  );
}

type Day = { stamps: Stamp[]; lines: { key: string; text: string; meta?: string }[] };

/** The day's stamp card: one stamp for each thing Stella finished, one being inked for each she is doing, and what comes next. */
function useDay(): Day {
  const chat = useChatRuntime();
  const conversationId = useUiState().state.conversationId;
  const running = useActivity(conversationId, chat.conversation.tasks).workingEntries;
  const done = useRecentlyDoneTasks();
  const next = useUpcomingSchedules()[0];
  const now = useMinute();
  const stamps: Stamp[] = [];
  for (let i = 0; i < done.length && stamps.length < STAMPS; i++) stamps.push("done");
  for (let i = 0; i < running.length && stamps.length < STAMPS; i++) stamps.push("inking");
  while (stamps.length < STAMPS) stamps.push("blank");
  const lines: Day["lines"] = [];
  const first = running[0] ?? done[0];
  if (first) lines.push({ key: first.id, text: first.title });
  if (next) lines.push({ key: next.id, text: next.name, meta: isEventIdle(next.nextRunAtMs) ? undefined : formatNextRun(next.nextRunAtMs, now) });
  return { stamps, lines };
}

const todayHeight = (lines: number) => 14 + TODAY_HEAD + 8 + STAMP + (lines > 0 ? 8 + lines * LINE_H : 0) + 14;

function Today({ p, day, top }: { p: Paper; day: Day; top: number }) {
  const tr = useT();
  return (
    <col noLook inert absolute={{ left: PHONE.bezel, top, right: PHONE.bezel }} pl={INSET} pr={INSET}>
      <box h={2} radius={1} border={p.stitch} borderWidth={1} borderDash={4} />
      <row h={TODAY_HEAD} mt={12} align="center">
        <text size={15} lineHeight={20} weight={800} color={p.ink} nowrap>
          {tr("email.history.today")}
        </text>
      </row>
      <row mt={8} h={STAMP} align="center" justify="between">
        {day.stamps.map((kind, slot) => (
          <StampSlot key={`${slot}-${kind}`} p={p} kind={kind} slot={slot} />
        ))}
      </row>
      {day.lines.length > 0 ? (
        <col mt={8}>
          {day.lines.map((line) => (
            <row key={line.key} h={LINE_H} align="center" gap={6} minW={0}>
              <text size={12} lineHeight={16} weight={700} color={p.ink} nowrap truncate shrink minW={0}>
                {line.text}
              </text>
              {line.meta ? (
                <text size={11.5} lineHeight={16} weight={700} color={p.inkSoft} nowrap shrink={false} features="'tnum' 1">
                  {line.meta}
                </text>
              ) : null}
            </row>
          ))}
        </col>
      ) : null}
    </col>
  );
}

type App = { key: string; label: string; node: ReactNode };

function useApps(controls: TopBarParts["controls"]): App[] {
  const tr = useT();
  const { hasConnectedAccount } = useAuthSessionState();
  const apps: App[] = [
    { key: "notifications", label: tr("shell.notifications.title"), node: controls.notifications },
    { key: "schedule", label: tr("global.schedule.dialogTitle"), node: controls.schedule },
    { key: "models", label: "AI", node: controls.models },
    { key: "account", label: tr(hasConnectedAccount ? "sidebar.account" : "sidebar.signIn"), node: controls.account },
  ];
  if (controls.settings) apps.push({ key: "settings", label: tr("settings.title"), node: controls.settings });
  return apps;
}

const noPress = () => {};

/** The phone standing at the window's start edge: clock, the grid of apps, and the day's stamps. */
function Standing({ controls }: { controls: TopBarParts["controls"] }) {
  const t = useTokens();
  const k = kit(t);
  const { p } = k;
  const apps = useApps(controls);
  const places = usePlaceCount();
  const day = useDay();
  const top = phoneTop();
  const gridEnd = PHONE.head + rowsFor(places + apps.length) * PHONE.row;
  const height = gridEnd + todayHeight(day.lines.length) + PHONE.bezel;
  return (
    <>
      <col id={PHONE.id} noLook absolute={{ left: PHONE.x, top }} w={PHONE.w} h={height} radius={40} fill={p.mint} shadows={k.mintLip} onPress={noPress}>
        <box inert absolute={{ left: PHONE.w / 2 - 18, top: 8 }} w={36} h={5} radius={2.5} fill={p.mintLip} />
        <box inert absolute={{ left: PHONE.bezel, top: PHONE.brow, right: PHONE.bezel, bottom: PHONE.bezel }} radius={32} fill={p.cream} />
        <Clock p={p} dark={t.dark} />
        <Today p={p} day={day} top={gridEnd} />
      </col>
      {apps.map((app, index) => {
        const at = cell(places + index);
        return (
          <box key={app.key} noLook absolute={{ left: PHONE.x + at.left, top: top + at.top }} w={PHONE.tile} h={PHONE.tile}>
            {app.node}
            <AppLabel color={p.ink}>{app.label}</AppLabel>
          </box>
        );
      })}
      <row noLook absolute={{ left: PHONE.x + PHONE.bezel, top: top + gridEnd + 14 }} w={SCREEN_W} h={TODAY_HEAD} pr={INSET} align="center" justify="end">
        {controls.stella}
      </row>
    </>
  );
}

/** The phone folded flat along the top of a small window: its apps in one row, without their names. */
function Folded({ controls }: { controls: TopBarParts["controls"] }) {
  const k = kit(useTokens());
  const apps = useApps(controls);
  const places = usePlaceCount();
  const count = places + apps.length;
  const width = BAR.pad * 2 + count * (BAR.tile + BAR.gap) - BAR.gap;
  return (
    <>
      <box id={PHONE.id} noLook absolute={{ left: barLeft(), top: BAR.y }} w={width} h={BAR.h} radius={17} fill={k.p.cream} shadows={k.lipSmall} onPress={noPress} />
      {apps.map((app, index) => (
        <box key={app.key} noLook absolute={{ left: barLeft() + barCell(places + index), top: BAR.y + BAR.pad }} w={BAR.tile} h={BAR.tile}>
          {app.node}
        </box>
      ))}
      <row noLook absolute={{ left: barLeft() + width + 8, top: BAR.y }} h={BAR.h} align="center">
        {controls.stella}
      </row>
    </>
  );
}

/** The top bar's controls as the phone's own apps, with the window's buttons alone in the far corner. */
export function PhoneBar({ controls }: TopBarParts) {
  const mode = usePhoneMode();
  const mac = phoneTop() > 20;
  return (
    <>
      <box noLook absolute={{ left: 0, top: 0, right: 0 }} h={mode === "bar" ? BAR.y + BAR.h + 4 : 34} windowDrag />
      {mode === "bar" ? <Folded key="bar" controls={controls} /> : <Standing key="phone" controls={controls} />}
      <row noLook absolute={mac ? { left: 14, top: 9 } : { right: 14, top: mode === "bar" ? BAR.y + 5 : 11 }} h={36} gap={8} align="center">
        {mac ? controls.window : controls.update}
        {mac ? controls.update : controls.window}
      </row>
    </>
  );
}

/** The room the standing phone keeps beside the conversation. */
export function PhoneRoom() {
  return usePhoneMode() === "phone" ? <box w={PHONE.room} h="full" shrink={false} inert /> : null;
}
