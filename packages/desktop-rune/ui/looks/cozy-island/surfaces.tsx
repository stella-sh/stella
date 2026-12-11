import { memo } from "react";
import type { Loop, VectorPath } from "../../rune";
import type { LookDefinition } from "../types";
import type { Paper } from "./palette";
import { BLOOM, SQUASH, kit, type Kit } from "./paper";
import { TileFace } from "./Phone";
import { BAR, PHONE, TILE_OF, phoneMode } from "./handset";
import { sparklePaths } from "./scene/art";

const TAG_POP = { scale: 0, dur: 0.5, bounce: 0.6 };
const BOB: Loop = {
  kind: "sequence",
  period: 2.6,
  times: 1,
  ease: "easeInOut",
  frames: [{ at: 0, y: 0 }, { at: 0.14, y: 4 }, { at: 0.28, y: 0 }, { at: 0.42, y: 4 }, { at: 0.56, y: 0 }, { at: 0.7, y: 3 }, { at: 0.84, y: 0 }, { at: 1, y: 0 }],
};
const ARROW = "M2.6 1.5H13.4Q15.6 1.5 14.3 3.4L9.4 10.4Q8 12.2 6.6 10.4L1.7 3.4Q0.4 1.5 2.6 1.5Z";

/** Who is speaking: a tab tilted on the bubble's top-left corner. */
export const NameTag = memo(function NameTag({ p, fresh }: { p: Paper; fresh: boolean }) {
  return (
    <row noLook inert absolute={{ left: 14, top: -15 }} h={24} px={11} radius={12} align="center" fill={p.tag} shadows={[{ x: 0, y: 2, blur: 0, spread: 0, color: p.tagLip }]} rotate={-0.06} origin={[0, 1]} enter={fresh ? TAG_POP : "none"}>
      <text size={12.5} lineHeight={16} weight={800} tracking={0.2} color={p.tagInk}>
        Stella
      </text>
    </row>
  );
});

/** The little arrow under a line of dialogue; it bobs a few times when the line is new, then rests. */
export const ContinueArrow = memo(function ContinueArrow({ p, fresh }: { p: Paper; fresh: boolean }) {
  return <vector noLook inert absolute={{ right: 22, bottom: -7 }} w={16} h={13} viewBox={[16, 13]} paths={[{ d: ARROW, fill: p.tag }]} loop={fresh ? BOB : undefined} enter="none" />;
});

const SCALLOP = 26;
const SCALLOPS = 46;

function awning(p: Paper): VectorPath[] {
  const paths: VectorPath[] = [];
  for (let i = 0; i < SCALLOPS; i++) {
    const x = i * SCALLOP;
    paths.push({ d: `M${x} 0H${x + SCALLOP}V9A${SCALLOP / 2} ${SCALLOP / 2} 0 0 1 ${x} 9Z`, fill: i % 2 === 0 ? p.mint : p.sunny });
  }
  return paths;
}

/** The scalloped awning along a sheet's top edge. */
const Awning = memo(function Awning({ p }: { p: Paper }) {
  return (
    <box noLook inert absolute={{ left: 0, top: 0, right: 0 }} h={24} clip={0}>
      <vector absolute={{ left: -SCALLOP / 2, top: 0 }} w={SCALLOP * SCALLOPS} h={24} viewBox={[SCALLOP * SCALLOPS, 24]} paths={awning(p)} cache />
    </box>
  );
});

/** A sparkle at a chip's corner while the pointer is over it. */
const Twinkle = memo(function Twinkle({ color }: { color: string }) {
  return <vector noLook inert absolute={{ right: -5, top: -7 }} w={16} h={16} viewBox={[16, 16]} paths={sparklePaths(color)} hoverOpacity={[0, 1]} opacity={0} motion={{ dur: 0.3, bounce: 0.5 }} />;
});

const BADGES: Record<string, { tile: number; paths: (ink: string) => VectorPath[] }> = {
  default: { tile: 0, paths: (ink) => [{ d: "M12 5.6C9.2 5.6 7.9 7.8 7.9 10.4V13.4L6.4 15.9H17.6L16.1 13.4V10.4C16.1 7.8 14.8 5.6 12 5.6Z", fill: ink }, { d: "M10.5 17.6Q12 19.2 13.5 17.6", stroke: ink, strokeWidth: 1.8, cap: "round" }] },
  success: { tile: 3, paths: (ink) => [{ d: "M7.2 12.6L10.6 16L16.9 8.6", stroke: ink, strokeWidth: 2.5, cap: "round" }] },
  error: { tile: 1, paths: (ink) => [{ d: "M12 6.8V13.2", stroke: ink, strokeWidth: 2.6, cap: "round" }, { d: "M12 17.2V17.3", stroke: ink, strokeWidth: 2.8, cap: "round" }] },
  loading: { tile: 2, paths: (ink) => [{ d: "M7.4 12V12.1M12 12V12.1M16.6 12V12.1", stroke: ink, strokeWidth: 2.8, cap: "round" }] },
};

/** What kind of news a banner brings, on a badge pinned to its corner. */
const Badge = memo(function Badge({ p, lips, kind }: { p: Paper; lips: Kit["tileLips"]; kind: string }) {
  const badge = BADGES[kind] ?? BADGES.default!;
  return (
    <box noLook inert absolute={{ left: -10, top: -10 }} w={26} h={26} radius={13} center fill={p.tiles[badge.tile]} shadows={lips[badge.tile]} rotate={-0.14} enter={{ scale: 0, dur: 0.6, bounce: 0.6 }}>
      <vector w={22} h={22} viewBox={[24, 24]} paths={badge.paths(p.ink)} />
    </box>
  );
});

const tileOf = (id: unknown, count: number) => {
  if (typeof id !== "string") return 0;
  let sum = 0;
  for (let i = 0; i < id.length; i++) sum += id.charCodeAt(i);
  return sum % count;
};

const FRESH_MS = 30_000;

export const surfaces: NonNullable<LookDefinition["surfaces"]> = {
  "bubble.assistant": (props, { t, about }) => {
    const k = kit(t);
    if (!about?.last) return { props: { fill: k.p.cream, gradient: undefined, radius: 18, shadows: k.lipSmall, mb: (props.mb ?? 0) + 2 } };
    const fresh = about.at !== undefined && Date.now() - about.at < FRESH_MS;
    return {
      props: { w: "full", maxW: "100%", px: 24, pt: 22, pb: 20, fill: k.p.cream, gradient: undefined, radius: 28, shadows: k.lip, mt: (props.mt ?? 0) + 16, mb: (props.mb ?? 0) + 6 },
      over: (
        <>
          <NameTag p={k.p} fresh={fresh} />
          <ContinueArrow p={k.p} fresh={fresh} />
        </>
      ),
    };
  },
  "bubble.user": (props, { t }) => {
    const k = kit(t);
    return { props: { fill: k.p.mint, radius: 18, shadows: [{ x: 0, y: 2, blur: 0, spread: 0, color: k.p.mintLip }], mb: (props.mb ?? 0) + 2 } };
  },
  composer: (props, { t }) => {
    const k = kit(t);
    const dragging = props.shadows !== undefined;
    return { props: { fx: undefined, fill: k.p.cream, radius: 28, border: dragging ? props.border : k.p.lip, borderWidth: 2, shadows: dragging ? props.shadows : k.lip } };
  },
  "composer.control": (props, { t, variant }) => {
    const k = kit(t);
    if (variant === "add") return { props: { fx: undefined, fill: k.p.tiles[0], border: undefined, shadows: k.tileLips[0], pressScale: 0.88, pressMotion: SQUASH } };
    if (variant === "send") return { props: { shadows: k.tealLip, pressScale: 0.86, pressMotion: SQUASH } };
    if (variant === "scroll") return { props: { fx: undefined, fill: k.p.cream, border: k.p.lip, borderWidth: 2, shadows: k.lipSmall, pressScale: 0.88, pressMotion: SQUASH, enter: BLOOM, exit: "fade" } };
    if (typeof props.id === "string" && props.id.startsWith("composer-add")) return { props: { fill: k.p.tiles[0], hoverFill: k.p.tiles[0], shadows: k.tileLips[0], pressScale: 0.86, pressMotion: SQUASH } };
    return { props: { pressScale: 0.88, pressMotion: SQUASH } };
  },
  chip: (props, { t }) => {
    const k = kit(t);
    const tile = tileOf(props.id, k.p.tiles.length);
    return {
      props: { fill: k.p.cream, border: k.p.tileLips[tile], borderWidth: 2, hoverFill: k.p.backing, focusFill: k.p.backing, hoverBorder: k.p.tileLips[tile], shadows: k.lipSmall, pressScale: 0.92, pressMotion: SQUASH },
      over: <Twinkle color={k.p.sunny} />,
    };
  },
  menu: (_props, { t }) => ({ props: { fx: undefined, border: kit(t).p.stitch, borderWidth: 1.5, borderDash: 5, radius: 20 } }),
  popover: (_props, { t }) => ({ props: { fx: undefined, border: kit(t).p.stitch, borderWidth: 1.5, borderDash: 5, radius: 20 } }),
  dialog: (props, { t }) => {
    const k = kit(t);
    return {
      props: { fx: undefined, fill: k.p.cream, gradient: undefined, border: k.p.lip, borderWidth: 2, radius: 28, clip: 28, shadows: k.sheet, pt: 22, enter: { opacity: 0, scale: 0.86, dur: 0.42, bounce: 0.4 } },
      over: <Awning p={k.p} />,
    };
  },
  toast: (_props, { t, variant }) => {
    const k = kit(t);
    return {
      props: { fx: undefined, fill: k.p.cream, border: k.p.lip, borderWidth: 2, radius: 22, clip: undefined, shadows: k.lip, enter: { y: -36, scale: 0.84, dur: 0.55, bounce: 0.55 } },
      over: <Badge p={k.p} lips={k.tileLips} kind={variant ?? "default"} />,
    };
  },
  button: (props, { t, variant }) => {
    const k = kit(t);
    const round = typeof props.h === "number" ? props.h / 2 : 16;
    if (variant === "primary") return { props: { radius: round, border: undefined, shadows: k.tealLip, pressScale: 0.93, pressMotion: SQUASH } };
    if (variant === "ghost") return { props: { radius: round, pressScale: 0.93, pressMotion: SQUASH } };
    return { props: { radius: round, fill: props.disabled ? props.fill : k.p.cream, shadows: [{ x: 0, y: 0, blur: 0, spread: 1.5, color: k.p.lip }, { x: 0, y: 2.5, blur: 0, spread: 1.5, color: k.p.lip }], pressScale: 0.93, pressMotion: SQUASH } };
  },
  "topbar.capsule": (_props, { t }) => {
    const k = kit(t);
    return { props: { fx: undefined, fill: k.p.cream, border: k.p.lip, borderWidth: 1.5, radius: 12, shadows: k.lipSmall, pressScale: 0.9, pressMotion: SQUASH } };
  },
  "topbar.button": (props, { t, about }) => {
    const id = about?.id ?? "";
    const tile = TILE_OF[id];
    if (tile === undefined) return {};
    const k = kit(t);
    const bar = phoneMode() === "bar";
    const size = bar ? BAR.tile : PHONE.tile;
    const radius = bar ? 11 : 18;
    const open = props.fill !== undefined;
    return {
      props: { noLook: true, w: size, h: size, px: 0, pr: 0, gap: 0, radius, fill: k.p.tiles[tile], hover: k.p.tiles[tile], shadows: open ? [{ x: 0, y: 0, blur: 0, spread: 2.5, color: k.p.teal }] : k.tileLips[tile], pressScale: 0.9, pressMotion: SQUASH, focusRing: { width: 2, offset: 2, color: t.c.ring, radius } },
      content: <TileFace id={id} />,
    };
  },
  "topbar.stella": (_props, { t }) => {
    const k = kit(t);
    return { props: { fx: undefined, radius: 19, fill: k.p.tiles[4], border: undefined, shadows: k.tileLips[4], pressScale: 0.9, pressMotion: SQUASH } };
  },
  rail: (_props, { t }) => {
    const k = kit(t);
    return { props: { fx: undefined, fill: k.p.cream, border: k.p.lip, borderWidth: 1.5, radius: 17, clip: 17, shadows: k.lipSmall } };
  },
};
