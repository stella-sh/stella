import { memo, useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { SocialCallParticipant, SocialIncomingCall } from "@stella/contracts/backend/social-calls";
import { useLocale, useT } from "@/shared/i18n";
import { Icon, type IconData } from "../../../../desktop-rune/ui/kit";
import { layer } from "../../../../desktop-rune/ui/theme";
import { PersonAvatar } from "../../../../desktop-rune/ui/features/messages/PersonAvatar";
import { phonePost } from "../../native/app";
import { phoneMenu, phoneSheet } from "../ask";
import { glyph } from "../icons";
import { rt, PRESS, tapLight, useRn } from "../kit";
import { type PhoneInsets, useRawInsets, setCallInset } from "../insets";
import { useWindowSize } from "../stage";
import { shownName } from "../messages/state";
import { callDuration, caller, phoneCalls, useCalls, type Active, type Route } from "./controller";
import { syncCallWords } from "./runtime";
import type { VideoRect } from "./peer";

const BG = "#101218";
const CELL = "#1C2029";
const FG = "#F7F8FC";
const MUTED = "#B7BFCD";
const END = "#D83346";
const ON = "#087B51";
const RAISE = layer.chrome + 1;
const BAR = 48;

const shape = (name: string, path: string): IconData => ({ name: `phone/rtc/${name}`, view: 24, body: `<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></g>` }) as IconData;
const mic = shape("mic", "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18v3");
const muted = shape("muted", "M9 5a3 3 0 0 1 6 1v5M9 9v3a3 3 0 0 0 5 2M5 11a7 7 0 0 0 11 6M19 11l-.5 3M12 18v3M3 3l18 18");
const headphones = shape("listen", "M3 14v-2a9 9 0 0 1 18 0v2M3 14h4v7H5a2 2 0 0 1-2-2ZM21 14h-4v7h2a2 2 0 0 0 2-2Z");
const deaf = shape("deaf", "M3 14v-2q0-3 2-5M8 4a9 9 0 0 1 13 8v4M3 14h4v7H5a2 2 0 0 1-2-2ZM17 17v4h2M3 3l18 18");
const camera = shape("camera", "M5 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2ZM15 10l6-4v12l-6-4");
const flip = shape("flip", "M4 10a8.5 8.5 0 0 1 15-3l1.5 2M16 9h5V4M20 14A8.5 8.5 0 0 1 5 17l-1.5-2M8 15H3v5M10 12a2 2 0 1 0 4 0a2 2 0 0 0-4 0");
const hangup = shape("leave", "M2 14c0-6 20-6 20 0v2q0 1-1 1l-4-.9q-1-.3-1-1.2v-2q-4-1-8 0v2q0 .9-1 1.2L3 17q-1 0-1-1Z");
const bluetooth = shape("bt", "M6 7l12 10-6 5V2l6 5L6 17");
const routeIcon = (route: Route) => route === "bluetooth" ? bluetooth : glyph(route === "speaker" ? "speaker-wave" : "phone-call");

type ControlProps = { id: string; icon: IconData; label: string; onPress: () => void; selected?: boolean; fill?: string; size?: number };
function Control({ id, icon, label, onPress, selected, fill, size = 48 }: ControlProps) {
  return <box id={`phone-call-${id}`} role="button" label={label} selected={selected} focusable w={size} h={size} radius={size / 2} fill={fill ?? (selected ? FG : "#2D323E")} center {...PRESS} onPress={() => { tapLight(); onPress(); }}>
    <Icon icon={icon} size={size < 46 ? 20 : 23} color={selected && !fill ? BG : FG} />
  </box>;
}

function Mute({ active, small }: { active: Active; small?: boolean }) {
  const t = useT();
  const off = active.muted || active.deafened;
  return <Control id="mute" icon={off ? muted : mic} label={t(off ? "calls.unmute" : "calls.mute")} selected={off} size={small ? 44 : undefined} onPress={phoneCalls.mute} />;
}

function Leave({ small }: { small?: boolean }) {
  const t = useT();
  return <Control id="leave" icon={hangup} label={t("calls.leave")} size={small ? 44 : 52} fill={END} onPress={phoneCalls.leave} />;
}

function Controls({ active: a, w }: { active: Active; w: number }) {
  const t = useT();
  const routeName = (route: Route) => t(`messages.phone.audioCall.${route}`);
  const choose = async () => {
    const selected = await phoneMenu("phone-call-route", a.routes.map((route) => ({ id: route, label: routeName(route), selected: route === a.route })), t("common.cancel"));
    if (selected && a.routes.includes(selected as Route)) phoneCalls.route(selected as Route);
  };
  return <row w="full" h={64} center gap={Math.max(5, Math.min(20, (w - 248) / 4))}>
    <Mute active={a} />
    <Control id="deafen" icon={a.deafened ? deaf : headphones} label={t(a.deafened ? "calls.undeafen" : "calls.deafen")} selected={a.deafened} onPress={phoneCalls.deafen} />
    <Control id="camera" icon={camera} label={t(a.video ? "calls.cameraOff" : "calls.cameraOn")} selected={a.video} onPress={phoneCalls.camera} />
    <Control id="route" icon={routeIcon(a.route)} label={routeName(a.route)} selected={a.route === "speaker"} onPress={() => void choose()} />
    <Leave />
  </row>;
}

const Status = memo(function Status({ phase, since, ringing, waiting }: { phase: Active["phase"]; since: number; ringing: boolean; waiting: boolean }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (phase !== "connected" || ringing || waiting) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      clearInterval(timer);
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      timer = setInterval(() => setNow(Date.now()), 1000);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", sync); };
  }, [phase, ringing, waiting]);
  const label = phase === "joining" ? t("calls.connecting") : phase === "reconnecting" ? t("calls.reconnecting") : ringing ? t("calls.ringing") : waiting ? t("calls.waiting") : callDuration(now - since);
  return <text {...rt(13, 500, 0, 16)} color={MUTED} features="'tnum' 1" maxLines={1}>{label}</text>;
});

function Title({ active: a, center, voiceOnly }: { active: Active; center?: boolean; voiceOnly?: boolean }) {
  const t = useT();
  const waiting = a.call?.participants.length === 1;
  return <col minW={0} grow={1} align={center ? "center" : "start"}>
    <text {...rt(center ? 17 : 15, 650, -0.2, 20)} color={FG} maxLines={1}>{voiceOnly ? t("calls.call") : a.title}</text>
    <Status phase={a.phase} since={a.since} ringing={waiting && !!a.call?.ringing.length} waiting={waiting} />
  </col>;
}

type Tile = VideoRect & { person: SocialCallParticipant; video: boolean; labelH: number };
type Area = { x: number; y: number; w: number; h: number };
function arrange(a: Active, area: Area) {
  const others = a.call?.participants ?? [];
  const shares = others.filter((p) => !!p.tracks.screen).map((person) => ({ id: `${person.personId}:screen`, person, share: true, video: true }));
  const people = others.map((person) => ({ id: `${person.personId}:camera`, person, share: false, video: person.personId === a.me ? a.video : !!person.tracks.camera }));
  const items = [...shares, ...people];
  const focus = items.find((item) => item.id === a.focus) ?? shares[0];
  const rest = items.filter((item) => item !== focus);
  const pages = Math.max(1, Math.ceil(rest.length / 4));
  const page = Math.min(pages - 1, a.page);
  const visible = rest.slice(page * 4, page * 4 + 4);
  const { x, y, w, h } = area;
  const wide = w > h;
  const gap = 8;
  const tiles: Tile[] = [];
  const put = (item: (typeof items)[number], left: number, top: number, width: number, height: number) => {
    const labelH = height < 80 ? 0 : 24;
    tiles.push({ ...item, x: Math.round(left), y: Math.round(top), width: Math.floor(width), height: Math.floor(height - labelH), labelH });
  };
  if (focus?.share && !wide && a.focus !== focus.id && visible.length > 1 && h > w * 1.15) {
    // A desktop is usually 16:9. Use the space below it for faces instead of letterboxing
    // most of the screen. Tapping the share still opens the tall, zoomable spotlight.
    const rows = Math.ceil(visible.length / 2);
    const mediaH = Math.max(104, Math.min(h * 0.6, Math.max(w * 9 / 16 + 24, h - rows * (w * 0.5 + 24))));
    const slotH = (h - mediaH) / rows;
    const slotW = (w + gap) / 2;
    put(focus, x, y, w, mediaH);
    visible.forEach((item, index) => put(item, x + (index % 2) * slotW, y + mediaH + gap + Math.floor(index / 2) * slotH, index === 2 && visible.length === 3 ? w : slotW - gap, slotH - gap));
  } else if (focus) {
    const strip = visible.length ? Math.min(135, (wide ? w : h) * 0.26) + gap : 0;
    put(focus, x, y, w - (wide ? strip : 0), h - (wide ? 0 : strip));
    const slot = ((wide ? h : w) + gap) / visible.length;
    visible.forEach((tile, i) => {
      if (wide) put(tile, x + w - strip + gap, y + i * slot, strip - gap, slot - gap);
      else put(tile, x + i * slot, y + h - strip + gap, slot - gap, strip - gap);
    });
  } else {
    // On a landscape phone a second row reduces each face to a thin strip. Use the
    // whole height for faces there; keep two rows for taller tablets and portrait.
    const cols = w > h * 2 && visible.length > 2 ? visible.length : visible.length > 2 || (visible.length === 2 && wide) ? 2 : 1;
    const rows = Math.max(1, Math.ceil(visible.length / cols));
    const cellW = (w + gap) / cols;
    const cellH = (h + gap) / rows;
    visible.forEach((item, i) => put(item, x + (i % cols) * cellW, y + Math.floor(i / cols) * cellH, cols === 2 && visible.length === 3 && i === 2 ? w : cellW - gap, cellH - gap));
  }
  return { tiles, pages, page };
}

function TileCard({ tile, a }: { tile: Tile; a: Active }) {
  const t = useT();
  const { person: p, width, height, share, labelH } = tile;
  const mine = p.personId === a.me;
  const person = a.call?.people[p.personId];
  const name = mine ? t("calls.you") : shownName(person, person?.handle);
  const size = Math.max(20, Math.min(112, Math.floor(Math.min(width, height) * 0.48)));
  const mutedHere = mine ? a.muted : p.muted;
  const deafHere = mine ? a.deafened : p.deafened;
  return <col id={`phone-call-tile-${tile.id}`} role="button" label={name} absolute={{ left: tile.x, top: tile.y }} w={width} h={height + labelH} onPress={() => phoneCalls.focus(tile.id)}>
    <box w={width} h={height} radius={16} fill={CELL} center>
      {person ? <PersonAvatar id={p.personId} name={person.name} src={person.avatarUrl} size={size} /> : null}
    </box>
    {labelH > 0 ? <row w="full" h={labelH} px={3} gap={4} center>
      {p.recording ? <box w={7} h={7} radius={4} fill="#FF6469" label={t("calls.record.mark", { name })} /> : null}
      {share ? <Icon icon={glyph("desktop")} size={13} color={MUTED} /> : null}
      {deafHere || mutedHere ? <Icon icon={deafHere ? deaf : muted} size={13} color={MUTED} /> : null}
      <text minW={0} shrink {...rt(13, 550, -0.1, 17)} color={FG} maxLines={1}>{name}</text>
    </row> : null}
  </col>;
}

function VoicePerson({ a, area }: { a: Active; area: Area }) {
  const p = a.call?.participants.find((p) => p.personId !== a.me);
  const peer = p?.personId ?? a.call?.ringing.find((id) => id !== a.me);
  const person = peer ? a.call?.people[peer] : undefined;
  const name = shownName(person, a.title);
  return <col center gap={16} absolute={{ left: area.x, top: area.y }} w={area.w} h={area.h}>
    <PersonAvatar id={person?.id ?? a.conversationId} name={name} src={person?.avatarUrl} size={Math.min(138, Math.round(area.h * 0.47))} />
    <row center gap={8} w="full">
      {p?.deafened || p?.muted ? <Icon icon={p.deafened ? deaf : muted} size={18} color={MUTED} /> : null}
      <text {...rt(24, 650, -0.5, 30)} maxLines={2} textAlign="center" color={FG}>{name}</text>
    </row>
    {person && !name.includes(`@${person.handle}`) ? <text {...rt(15, 500, 0, 18)} color={MUTED} maxLines={1}>{`@${person.handle}`}</text> : null}
  </col>;
}
function Stage({ a, i, obscured }: { a: Active; i: PhoneInsets; obscured: boolean }) {
  const t = useT();
  const { w, h } = useWindowSize();
  useLayoutEffect(() => {
    if (__native.env.platform !== "android") return;
    phonePost({ cmd: "rtc.stage", expanded: true });
    return () => phonePost({ cmd: "rtc.stage", expanded: false });
  }, []);
  const width = w - i.left - i.right - 24;
  const bottom = Math.max(i.bottom, 10);
  const top = Math.max(4, i.top) + 54;
  const layout = useMemo(() => arrange(a, { x: i.left + 12, y: top, w: width, h: h - top - bottom - 72 }), [a, i.left, top, width, h, bottom]);
  const valid = width >= 240 && h > top + bottom + 145;
  useLayoutEffect(() => {
    phoneCalls.layout(!valid || obscured ? [] : layout.tiles.filter((tile) => tile.video).map(({ person: _, video: _video, labelH: _h, ...tile }) => tile));
  }, [layout, valid, obscured]);
  if (!valid) return null;
  const { tiles, pages, page } = layout;
  const voiceOnly = a.call?.kind === "dm" && !tiles.some((tile) => tile.video);
  return <box id="phone-call-stage" fixed inset={0} raise={RAISE} fill={BG} modal={{ clickOutside: false }} onDismiss={phoneCalls.minimize}>
    <row absolute={{ top: top - 52, left: i.left + 12, right: i.right + 12 }} h={44} align="center" gap={6}>
      <Control id="minimize" icon={glyph("chevron-down")} label={t("messages.phone.audioCall.minimize")} size={44} fill={CELL} onPress={phoneCalls.minimize} />
      <Title active={a} center voiceOnly={voiceOnly} />
      {pages > 1 ? <row id="phone-call-page" h={44} role="button" label={t("common.next")} align="center" gap={3} onPress={() => phoneCalls.page((page + 1) % pages)}>
        <text {...rt(14, 600, 0, 17)} color={FG}>{`${page + 1}/${pages}`}</text><Icon icon={glyph("chevron-right")} size={14} color={FG} />
      </row> : null}
      {a.video ? <Control id="flip" icon={flip} label={t("messages.phone.audioCall.flip")} fill={CELL} size={44} onPress={phoneCalls.flip} /> : pages === 1 ? <box w={44} /> : null}
    </row>
    {voiceOnly ? <VoicePerson a={a} area={{ x: i.left + 16, y: top, w: width - 8, h: h - top - bottom - 72 }} /> : tiles.map((tile) => <TileCard key={tile.id} tile={tile} a={a} />)}
    <box absolute={{ left: i.left + 12, right: i.right + 12, bottom }} h={64}><Controls active={a} w={width} /></box>
  </box>;
}

function CallBar({ a, i }: { a: Active; i: PhoneInsets }) {
  const t = useT();
  return <row id="phone-call-bar" fixed absolute={{ top: i.top, left: i.left, right: i.right }} h={BAR} pl={16} pr={8} gap={8} align="center" fill={BG} raise={RAISE}>
    <row id="phone-call-return" role="button" label={t("messages.phone.audioCall.back")} h="full" grow={1} minW={0} gap={10} align="center" onPress={phoneCalls.expand}>
      <Icon icon={a.video ? camera : glyph("phone-call")} size={20} color="#64DFB3" />
      <Title active={a} />
    </row>
    <Mute active={a} small />
    <Leave small />
  </row>;
}

function Incoming({ ring, i }: { ring: SocialIncomingCall; i: PhoneInsets }) {
  const t = useT();
  const c = useRn();
  return <row id="phone-incoming" fixed absolute={{ top: i.top + 1, left: i.left + 6, right: i.right + 6 }} raise={RAISE + 1} py={16} px={12} gap={10} fill={c.background} border={c.border} radius={24} align="center" enter={{ opacity: 0, y: -14, dur: 0.22 }}>
    <PersonAvatar id={ring.from.id} name={ring.from.name} src={ring.from.avatarUrl} size={44} />
    <col minW={0} grow={1} gap={2}>
      <text {...rt(16, 650, -0.2, 20)} maxLines={1} color={c.text}>{caller(ring)}</text>
      <text {...rt(13, 500, 0, 16)} maxLines={2} color={c.textMuted}>{ring.kind === "dm" ? t("calls.incoming.title") : t("calls.incoming.group", { name: shownName(ring.from) })}</text>
    </col>
    <Control id="decline" label={t("calls.incoming.decline")} icon={hangup} fill={END} onPress={() => phoneCalls.decline(ring)} />
    <Control id="answer" label={t("calls.incoming.accept")} icon={glyph("phone-call")} fill={ON} onPress={() => phoneCalls.answer(ring)} />
  </row>;
}

export function PhoneCallLayer() {
  const { active, incoming, error } = useCalls();
  const i = useRawInsets();
  const locale = useLocale();
  const t = useT();
  const bar = !!active && !active.expanded;
  useEffect(syncCallWords, [locale]);
  useLayoutEffect(() => {
    setCallInset(bar ? BAR : 0);
    return () => setCallInset(0);
  }, [bar]);
  useEffect(() => {
    if (!error) return;
    phoneCalls.clearError();
    void phoneSheet({ title: t("calls.errorTitle"), message: error, cancel: t("common.gotIt"), actions: [], alert: true });
  }, [error, t]);
  return <>
    {active ? active.expanded ? <Stage a={active} i={i} obscured={!!incoming} /> : <CallBar a={active} i={i} /> : null}
    {incoming ? <Incoming ring={incoming} i={i} /> : null}
  </>;
}