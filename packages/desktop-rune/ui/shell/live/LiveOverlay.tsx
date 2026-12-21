import { memo, useEffect, useMemo, useState } from "react";
import type { LiveMark, LiveRect, LiveReply, LiveState } from "@stella/contracts/desktop/live-control";
import { useLiveControl } from "@/features/live-control/use-live-control";
import type { VectorPath } from "../../../host/rune-jsx/props";
import { Icon, Icons, withStroke } from "../../kit";
import { fontSize, radius } from "../../theme";
import { systemFontFamily } from "../../theme/system-font";
import { useAuxWindow } from "../aux-window";
import { LIVE, readable } from "./live-look";

const POINTER = "M3 2.2 L3 21.4 L8 16.8 L11.3 24.1 L15 22.4 L11.8 15.3 L18.6 14.8 Z";
const POINTER_PATHS: VectorPath[] = [
  { d: "M4 4 L4 23.2 L9 18.6 L12.3 25.9 L16 24.2 L12.8 17.1 L19.6 16.6 Z", fill: "rgba(0,0,0,0.22)" },
  { d: POINTER, fill: LIVE.blue, stroke: LIVE.casing, strokeWidth: 1.8, cap: "round" },
];
const NOTE_W = 270;
const REPLY_W = 380;

/** How long a finished reply stays: long enough to notice and read, a question until it is answered. */
const readingMs = (text: string) => Math.min(14_000, 2_600 + text.length * 62);

const Pointer = memo(function Pointer({ x, y, ms, press }: { x: number; y: number; ms: number; press: number }) {
  const dur = Math.max(0.09, ms / 1000);
  return (
    // Across and down on slightly different springs: the pointer arrives on a curve, as a hand would.
    <box absolute={{ left: 0, top: 0 }} x={x} motion={{ dur, bounce: 0 }} inert enter="none" exit={{ opacity: 0, dur: 0.2, bounce: 0 }}>
      <box y={y} motion={{ dur: dur * 1.16, bounce: 0 }} w={1} h={1}>
        {press > 0 ? <box key={press} absolute={{ left: -19, top: -19 }} w={38} h={38} radius={radius["3xl"]} border={LIVE.blue} borderWidth={2.5} opacity={0} enter={{ opacity: 0.95, scale: 0.2, dur: 0.42, bounce: 0 }} exit="none" /> : null}
        <vector key={`p${press}`} absolute={{ left: -3, top: -2 }} w={24} h={29} viewBox={[24, 29]} paths={POINTER_PATHS} origin={[0.12, 0.08]} enter={press > 0 ? { scale: 0.78, opacity: 1, dur: 0.22, bounce: 0.3 } : { scale: 0.2, opacity: 0, dur: 0.3, bounce: 0.2 }} exit="none" />
      </box>
    </box>
  );
});

const Words = memo(function Words({ reply, ink, family }: { reply: LiveReply; ink: LiveState["ink"]; family: string }) {
  const size = ink.large ? fontSize["3xl"] : fontSize.lg;
  return (
    <box maxW={REPLY_W} px={ink.large ? 20 : 15} py={ink.large ? 13 : 9} radius={ink.large ? radius["4xl"] : radius["3xl"]} fill={reply.kind === "ask" ? LIVE.ask : LIVE.surface} border={LIVE.line} shadows={LIVE.shadow} layout={0.14} role="status" label={reply.text}>
      <text family={family} size={size} weight={500} lineHeight={Math.round(size * 1.38)} color={reply.kind === "ask" ? LIVE.text : readable(ink.color)}>
        {reply.text}
      </text>
    </box>
  );
});

function useShown(reply: LiveReply | null): LiveReply | null {
  const [gone, setGone] = useState(0);
  useEffect(() => {
    if (!reply?.done || reply.kind === "ask") return;
    const timer = setTimeout(() => setGone(reply.id), readingMs(reply.text));
    return () => clearTimeout(timer);
  }, [reply]);
  return reply && reply.id !== gone ? reply : null;
}

type Area = { width: number; height: number };
const local = (rect: LiveRect, ox: number, oy: number): LiveRect => ({ ...rect, x: rect.x - ox, y: rect.y - oy });

const Outline = memo(function Outline({ rect }: { rect: LiveRect }) {
  const pad = 5;
  return (
    <box absolute={{ left: rect.x - pad - 2, top: rect.y - pad - 2 }} w={rect.width + pad * 2 + 4} h={rect.height + pad * 2 + 4} radius={radius.xl} border={LIVE.casing} borderWidth={6} inert enter={{ opacity: 0, scale: 1.12, dur: 0.28, bounce: 0.15 }}>
      <box absolute={{ left: 1.5, top: 1.5 }} w={rect.width + pad * 2 + 1} h={rect.height + pad * 2 + 1} radius={radius.lg} border={LIVE.blue} borderWidth={3} />
    </box>
  );
});

const Note = memo(function Note({ text, family, ink }: { text: string; family: string; ink?: LiveState["ink"] }) {
  const size = ink?.large ? fontSize["3xl"] : ink ? fontSize.xl : fontSize.lg;
  return (
    <box maxW={NOTE_W} px={13} py={8} radius={radius["3xl"]} fill={LIVE.surface} border={LIVE.line} shadows={LIVE.shadow}>
      <text family={family} size={size} weight={ink ? 600 : 500} lineHeight={Math.round(size * 1.35)} color={readable(ink?.color ?? null)}>{text}</text>
    </box>
  );
});

/** A note and the arrow from it to the thing it is about, on whichever side has the room. */
const Pointing = memo(function Pointing({ rect, text, family, area }: { rect: LiveRect; text: string; family: string; area: Area }) {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const reach = 74;
  const need = reach + NOTE_W + 24;
  const side = area.width - (rect.x + rect.width) > need ? 1 : rect.x > need ? -1 : 0;
  const down = cy < area.height / 2 ? 1 : -1;
  const tip = side ? { x: side > 0 ? rect.x + rect.width + 7 : rect.x - 7, y: cy } : { x: cx, y: down > 0 ? rect.y + rect.height + 7 : rect.y - 7 };
  const tail = side ? { x: tip.x + side * reach, y: cy + down * 44 } : { x: cx + 26, y: tip.y + down * reach };
  const bend = side ? { x: tip.x + side * reach * 0.42, y: tail.y } : { x: tail.x, y: tip.y + down * reach * 0.42 };
  const angle = Math.atan2(tip.y - bend.y, tip.x - bend.x);
  const wing = (turn: number) => `${tip.x - Math.cos(angle + turn) * 14} ${tip.y - Math.sin(angle + turn) * 14}`;
  const box = { x: Math.min(tip.x, tail.x) - 24, y: Math.min(tip.y, tail.y) - 24, w: Math.abs(tip.x - tail.x) + 48, h: Math.abs(tip.y - tail.y) + 48 };
  const d = `M${tail.x} ${tail.y} Q${bend.x} ${bend.y} ${tip.x} ${tip.y} M${wing(0.52)} L${tip.x} ${tip.y} L${wing(-0.52)}`;
  const shifted = d.replace(/([MQL ])(-?[\d.]+) (-?[\d.]+)/gu, (_all, lead: string, px: string, py: string) => `${lead}${Number(px) - box.x} ${Number(py) - box.y}`);
  return (
    <>
      <vector
        absolute={{ left: box.x, top: box.y }}
        w={box.w}
        h={box.h}
        viewBox={[box.w, box.h]}
        paths={[{ d: shifted, stroke: LIVE.casing, strokeWidth: 7.5, cap: "round" }, { d: shifted, stroke: LIVE.blue, strokeWidth: 3.6, cap: "round" }]}
        inert
        origin={[(tail.x - box.x) / box.w, (tail.y - box.y) / box.h]}
        enter={{ opacity: 0, scale: 0.55, dur: 0.32, bounce: 0.2 }}
      />
      {text ? (
        <col absolute={side > 0 ? { left: tail.x + 6, top: tail.y - 18 } : side < 0 ? { right: area.width - tail.x + 6, top: tail.y - 18 } : down > 0 ? { left: Math.max(12, tail.x - NOTE_W / 2), top: tail.y + 4 } : { left: Math.max(12, tail.x - NOTE_W / 2), bottom: area.height - tail.y + 4 }} inert enter={{ opacity: 0, y: 6, dur: 0.26, bounce: 0 }}>
          <Note text={text} family={family} />
        </col>
      ) : null}
    </>
  );
});

const STROKE_MS = 260;

/** A stroke drawn from its first point to its last, as a hand would. Many points make a curve, a few keep their corners. */
const Stroke = memo(function Stroke({ points, color, ox, oy }: { points: Array<{ x: number; y: number }>; color: string | null; ox: number; oy: number }) {
  const [drawn, setDrawn] = useState(0);
  useEffect(() => {
    const started = performance.now();
    const timer = setInterval(() => {
      const now = Math.min(1, (performance.now() - started) / STROKE_MS);
      setDrawn(now);
      if (now === 1) clearInterval(timer);
    }, 16);
    return () => clearInterval(timer);
  }, []);
  const left = Math.min(...points.map((at) => at.x)) - 8;
  const top = Math.min(...points.map((at) => at.y)) - 8;
  const w = Math.max(...points.map((at) => at.x)) - left + 8;
  const h = Math.max(...points.map((at) => at.y)) - top + 8;
  const reach = drawn * (points.length - 1);
  const whole = Math.floor(reach);
  const shown = points.slice(0, whole + 1).map((at) => ({ x: at.x - left, y: at.y - top }));
  const next = points[whole + 1];
  const last = points[whole]!;
  if (next) shown.push({ x: last.x + (next.x - last.x) * (reach - whole) - left, y: last.y + (next.y - last.y) * (reach - whole) - top });
  const spot = (at: { x: number; y: number }) => `${at.x.toFixed(1)} ${at.y.toFixed(1)}`;
  const curved = points.length > 5;
  const d = shown.reduce((path, at, i) => {
    if (i === 0) return `M${spot(at)}`;
    const after = shown[i + 1];
    if (!curved || !after) return `${path} L${spot(at)}`;
    return `${path} Q${spot(at)} ${spot({ x: (at.x + after.x) / 2, y: (at.y + after.y) / 2 })}`;
  }, "");
  return (
    <vector absolute={{ left: left - ox, top: top - oy }} w={w} h={h} viewBox={[w, h]} inert exit={{ opacity: 0, dur: 0.18, bounce: 0 }}
      paths={[{ d, stroke: LIVE.casing, strokeWidth: 7, cap: "round" }, { d, stroke: color ?? LIVE.blue, strokeWidth: 3.6, cap: "round" }]} />
  );
});

const Checklist = memo(function Checklist({ mark, family }: { mark: Extract<LiveMark, { kind: "list" }>; family: string }) {
  return (
    <col absolute={{ right: 28, top: 120 }} w={290} px={18} py={15} gap={10} radius={radius["3xl"]} fill={LIVE.surface} border={LIVE.line} shadows={LIVE.shadow} inert enter={{ opacity: 0, x: 26, dur: 0.34, bounce: 0.12 }} role="list" label={mark.title}>
      {mark.title ? <text family={family} size={fontSize.lg} weight={600} lineHeight={20} color={LIVE.text}>{mark.title}</text> : null}
      {mark.items.map((item, i) => (
        <row key={i} gap={10} align="start" role="listitem">
          <box w={18} h={18} mt={1} shrink={false} center radius={radius.full} fill={item.done ? LIVE.text : undefined} border={item.done ? LIVE.text : LIVE.weak} borderWidth={1.5} motion={{ dur: 0.2, bounce: 0 }}>
            {item.done ? <box enter={{ scale: 0.2, opacity: 0, dur: 0.28, bounce: 0.4 }}><Icon icon={withStroke(Icons.stella.Check, 3)} size={11} color={LIVE.onText} /></box> : null}
          </box>
          <text family={family} size={fontSize.lg} lineHeight={20} color={item.done ? LIVE.weak : LIVE.text} strike={item.done} grow={1} shrink minW={0}>{item.text}</text>
        </row>
      ))}
    </col>
  );
});

/** Everything Live control draws over the other apps: Stella's pointer, her words and her drawings. */
export const LiveOverlay = memo(function LiveOverlay() {
  const { api, snapshot } = useAuxWindow();
  const live = useLiveControl(api?.liveControl);
  const family = useMemo(() => systemFontFamily(), []);
  const reply = useShown(live?.reply ?? null);
  const [away, setAway] = useState(false);
  const cursor = live?.cursor ?? null;
  const working = live?.status === "acting" || live?.status === "thinking";
  // The pointer goes home to the orb once there has been nothing for it to do for a while.
  useEffect(() => {
    setAway(false);
    if (working || !cursor) return;
    const timer = setTimeout(() => setAway(true), 7_000);
    return () => clearTimeout(timer);
  }, [cursor, working]);

  if (!live) return null;
  const { x: ox, y: oy, width, height } = snapshot.bounds;
  const area = { width, height };
  const home = live.home;
  const at = cursor && !away ? { x: cursor.x - ox, y: cursor.y - oy } : null;
  const place = at
    ? {
        ...(at.x + REPLY_W + 40 > width ? { right: width - at.x + 8 } : { left: at.x + 20 }),
        ...(at.y + 150 > height ? { bottom: height - at.y + 10 } : { top: at.y + 28 }),
      }
    : null;

  return (
    <>
      {live.marks.map((mark) => {
        if (mark.kind === "point") return <Pointing key={mark.id} rect={local(mark.rect, ox, oy)} text={mark.text} family={family} area={area} />;
        if (mark.kind === "box") {
          const rect = local(mark.rect, ox, oy);
          return [
            <Outline key={mark.id} rect={rect} />,
            mark.text ? <col key={`${mark.id}t`} absolute={{ left: Math.max(8, rect.x - 6), top: rect.y + rect.height + 14 }} inert><Note text={mark.text} family={family} /></col> : null,
          ];
        }
        if (mark.kind === "stroke") return <Stroke key={mark.id} points={mark.points} color={mark.color} ox={ox} oy={oy} />;
        if (mark.kind === "label") {
          return (
            <row key={mark.id} absolute={{ left: mark.x - ox - NOTE_W / 2, top: mark.y - oy - 20 }} w={NOTE_W} justify="center" inert enter={{ opacity: 0, scale: 0.8, dur: 0.24, bounce: 0.25 }}>
              <Note text={mark.text} family={family} ink={mark.ink} />
            </row>
          );
        }
        return <Checklist key={mark.id} mark={mark} family={family} />;
      })}
      {at ? <Pointer x={at.x} y={at.y} ms={cursor!.ms} press={cursor!.press} /> : null}
      {reply && place ? (
        <col key={`at${reply.id}`} absolute={place} inert enter={{ opacity: 0, y: 8, scale: 0.96, dur: 0.22, bounce: 0.1 }} exit={{ opacity: 0, dur: 0.18, bounce: 0 }}>
          <Words reply={reply} ink={live.ink} family={family} />
        </col>
      ) : reply ? (
        <row key={`home${reply.id}`} absolute={{ left: home.x - ox - REPLY_W / 2, top: home.y - oy + (live.field ? 124 : 72) }} w={REPLY_W} justify="center" inert enter={{ opacity: 0, y: -8, scale: 0.96, dur: 0.24, bounce: 0.1 }} exit={{ opacity: 0, dur: 0.18, bounce: 0 }}>
          <Words reply={reply} ink={live.ink} family={family} />
        </row>
      ) : null}
    </>
  );
});