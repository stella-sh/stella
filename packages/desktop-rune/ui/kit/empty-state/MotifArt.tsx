import { Fragment, type ReactNode } from "react";
import { derive, hex, mixOklch, type Gradient, type Shadow, type Tokens, useTokens } from "../../theme";
import type { Frame, Loop } from "../../rune";

export type EmptyStateMotif =
  | "files"
  | "apps"
  | "views"
  | "game"
  | "search"
  | "inbox"
  | "working"
  | "schedule"
  | "notifications"
  | "updates"
  | "mail"
  | "browser"
  | "trash"
  | "unavailable"
  | "preview"
  | "blank"
  | "changes"
  | "meetings"
  | "tidy";

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const SAMPLES = 24;

const BRAND = ["#00aad8", "#3493d9", "#4878db", "#7449c5", "#be57a4"] as const;

const AURORA_DIAG: Gradient = {
  angle: 45,
  stops: [
    [0, BRAND[0]],
    [0.5, BRAND[2]],
    [1, BRAND[4]],
  ],
};

const AURORA_VERT: Gradient = {
  angle: 0,
  stops: [
    [0, BRAND[0]],
    [0.5, BRAND[2]],
    [1, BRAND[4]],
  ],
};

type Paint = {
  dark: boolean;
  themeKey: string;
  cardFill: string;
  cardBorder: string;
  cardShadow: Shadow[];
  ghostFill: string;
  ghostBorder: string;
  insetFill: string;
  rimFill: string;
  screenFill: string;
  groundFill: string;
  line: string;
  lineSoft: string;
  ring: string;
  tick: string;
  tickMajor: string;
  lensFill: string;
  lensBorder: string;
  diffAddBg: string;
  diffDelBg: string;
};

function makePaint(t: Tokens): Paint {
  const c = t.c;
  const dark = t.dark;
  const weak = (pct: number) => mixOklch(c.textWeak, pct, "transparent");
  const cardFill = dark ? mixOklch(c.foreground, 6, c.card) : c.card;
  return {
    dark,
    themeKey: `${t.themeId}:${dark ? "d" : "l"}`,
    cardFill,
    cardBorder: mixOklch(c.foreground, dark ? 14 : 11, "transparent"),
    cardShadow: [{ x: 0, y: dark ? 4 : 3, blur: dark ? 12 : 10, color: dark ? "rgba(0,0,0,0.28)" : "rgba(15,23,42,0.07)" }],
    ghostFill: mixOklch(cardFill, 45, "transparent"),
    ghostBorder: weak(44),
    insetFill: mixOklch(c.foreground, dark ? 10 : 7, cardFill),
    rimFill: mixOklch(c.foreground, dark ? 5 : 3, cardFill),
    screenFill: dark ? mixOklch(c.background, 84, "#000000") : mixOklch(c.foreground, 5, cardFill),
    groundFill: mixOklch(c.foreground, dark ? 15 : 13, cardFill),
    line: weak(32),
    lineSoft: weak(18),
    ring: mixOklch(c.foreground, dark ? 14 : 11, "transparent"),
    tick: weak(32),
    tickMajor: weak(56),
    lensFill: mixOklch(cardFill, dark ? 64 : 76, "transparent"),
    lensBorder: weak(52),
    diffAddBg: "rgba(0, 170, 216, 0.14)",
    diffDelBg: "rgba(190, 87, 164, 0.14)",
  };
}

function svgColor(attr: "fill" | "stroke", css: string): string {
  const h = hex(css);
  if (h.length === 9) return `${attr}="${h.slice(0, 7)}" ${attr}-opacity="${+(parseInt(h.slice(7), 16) / 255).toFixed(3)}"`;
  return `${attr}="${h}"`;
}

const auroraSvgDef = (id: string, vertical = false) =>
  `<defs><linearGradient id="${id}" x1="0" y1="1" x2="${vertical ? 0 : 1}" y2="0"><stop offset="0" stop-color="${BRAND[0]}"/><stop offset="0.5" stop-color="${BRAND[2]}"/><stop offset="1" stop-color="${BRAND[4]}"/></linearGradient></defs>`;

const wave = (t: number) => (1 - Math.cos(TAU * t)) / 2;

function sampled(period: number, delay: number, frame: (p: number) => Omit<Frame, "at">, samples = SAMPLES): Loop {
  const phase = (((-delay / period) % 1) + 1) % 1;
  return {
    kind: "sequence",
    period,
    ease: "linear",
    frames: Array.from({ length: samples + 1 }, (_, i) => ({ at: i / samples, ...frame(wave(i / samples + phase)) })),
  };
}

function sampledRaw(period: number, frame: (t: number) => Omit<Frame, "at">, samples = 48): Loop {
  return {
    kind: "sequence",
    period,
    ease: "linear",
    frames: Array.from({ length: samples + 1 }, (_, i) => ({ at: i / samples, ...frame(i / samples) })),
  };
}

const loopCache = new Map<string, Loop>();
const LOOP_CACHE_MAX = 128;

function cachedLoop(key: string, make: () => Loop): Loop {
  let hit = loopCache.get(key);
  if (!hit) {
    if (loopCache.size >= LOOP_CACHE_MAX) {
      const oldest = loopCache.keys().next().value;
      if (oldest !== undefined) loopCache.delete(oldest);
    }
    hit = make();
    loopCache.set(key, hit);
  }
  return hit;
}

function floatLoop(period: number, delay: number, dy: number, dRotDeg: number): Loop {
  const key = `f:${period}:${delay}:${dy.toFixed(3)}:${dRotDeg}`;
  return cachedLoop(key, () => sampled(period, delay, (p) => ({ y: -dy * p, rotate: dRotDeg * DEG * p })));
}

function sweepLoop(art: number): Loop {
  const key = `sw:${art}`;
  return cachedLoop(key, () => sampled(7, 0, (p) => ({ x: art * (-0.04 + 0.08 * p), y: -art * 0.02 * p })));
}

function spinLoop(period: number, dir: 1 | -1 = 1): Loop {
  const key = `sp:${period}:${dir}`;
  return cachedLoop(key, () => ({
    kind: "sequence",
    period,
    ease: "linear",
    frames: [0, 0.25, 0.5, 0.75, 1].map((at) => ({ at, rotate: dir * at * TAU })),
  }));
}

const ZERO_ABS = { left: 0, top: 0 } as const;

type Ctx = { art: number; s: number; p: Paint; live: boolean; id: string };

function Card({
  ctx,
  cx,
  cy,
  w,
  h,
  r = 9,
  rot = 0,
  delay = 0,
  period = 7,
  dy = 3,
  dRot = 1.4,
  ghost = false,
  loop,
  children,
}: {
  ctx: Ctx;
  cx: number;
  cy: number;
  w: number;
  h: number;
  r?: number;
  rot?: number;
  delay?: number;
  period?: number;
  dy?: number;
  dRot?: number;
  ghost?: boolean;
  loop?: Loop;
  children?: ReactNode;
}) {
  const { art, s, p, live } = ctx;
  const pw = w * s;
  const ph = h * s;
  const left = art / 2 + cx * s - pw / 2;
  const top = art / 2 + cy * s - ph / 2;
  const anim = live ? (loop ?? floatLoop(period, delay, dy * s, dRot)) : undefined;
  return (
    <col
      absolute={{ left, top }}
      w={pw}
      h={ph}
      radius={r * s}
      fill={ghost ? p.ghostFill : p.cardFill}
      border={ghost ? p.ghostBorder : p.cardBorder}
      borderWidth={Math.max(1, 1.15 * s)}
      borderDash={ghost ? 3.8 * s : undefined}
      shadows={ghost ? undefined : p.cardShadow}
      rotate={rot ? rot * DEG : undefined}
      loop={anim}
      clip={r * s}
    >
      {children}
    </col>
  );
}

function Bar({ s, w, h = 3, fill, gradient, opacity }: { s: number; w: number; h?: number; fill?: string; gradient?: Gradient; opacity?: number }) {
  return <box w={w * s} h={h * s} radius={(h * s) / 2} fill={fill} gradient={gradient} opacity={opacity} shrink={false} />;
}

function PillRow({
  ctx,
  cx,
  cy,
  w,
  dotColor,
  delay = 0,
}: {
  ctx: Ctx;
  cx: number;
  cy: number;
  w: number;
  dotColor: string;
  delay?: number;
}) {
  const { art, s, p, live } = ctx;
  const pw = w * s;
  const ph = 14 * s;
  const left = art / 2 + cx * s - pw / 2;
  const top = art / 2 + cy * s - ph / 2;
  return (
    <row
      absolute={{ left, top }}
      w={pw}
      h={ph}
      px={5 * s}
      gap={4 * s}
      align="center"
      radius={ph / 2}
      fill={p.cardFill}
      border={p.cardBorder}
      borderWidth={Math.max(1, 1.1 * s)}
      shadows={p.cardShadow}
      loop={live ? floatLoop(8, delay, 2.5 * s, 1.1) : undefined}
    >
      <box w={5 * s} h={5 * s} radius={2.5 * s} fill={dotColor} shrink={false} />
      <box grow={1} h={3 * s} radius={1.5 * s} fill={p.line} />
    </row>
  );
}

function ClockDial({ ctx, period = 20, showCheck = false }: { ctx: Ctx; period?: number; showCheck?: boolean }) {
  const { art, s, p, live } = ctx;
  const dialSide = 120 * s;
  const off = (art - dialSide) / 2;
  const r = 56;
  const ticks = Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * TAU;
    const major = i % 3 === 0;
    const tr = major ? 47 : 47;
    return `<circle cx="${(60 + tr * Math.sin(a)).toFixed(2)}" cy="${(60 - tr * Math.cos(a)).toFixed(2)}" r="${major ? 1.85 : 1.15}" ${svgColor("fill", major ? p.tickMajor : p.tick)}/>`;
  }).join("");
  const dialSvg = `<circle cx="60" cy="60" r="${r}" fill="none" ${svgColor("stroke", p.ring)} stroke-width="1.25"/>${ticks}`;

  const sweepStart = -110 * DEG;
  const sx = (60 + r * Math.sin(sweepStart)).toFixed(2);
  const sy = (60 - r * Math.cos(sweepStart)).toFixed(2);
  const handSvg =
    `<defs><linearGradient id="es-arc" x1="${sx}" y1="${sy}" x2="60" y2="4" gradientUnits="userSpaceOnUse">` +
    `<stop offset="0" stop-color="${BRAND[0]}" stop-opacity="0"/>` +
    `<stop offset="0.55" stop-color="${BRAND[2]}" stop-opacity="0.65"/>` +
    `<stop offset="1" stop-color="${BRAND[4]}" stop-opacity="1"/>` +
    `</linearGradient></defs>` +
    `<path d="M ${sx} ${sy} A ${r} ${r} 0 0 1 60 4" fill="none" stroke="url(#es-arc)" stroke-width="2.6" stroke-linecap="round"/>` +
    `<circle cx="60" cy="4" r="4" fill="${BRAND[4]}"/>` +
    `<circle cx="60" cy="4" r="1.6" fill="#ffffff" opacity="0.92"/>`;

  const badge = 26 * s;
  return (
    <>
      <box absolute={{ left: off, top: off }} w={dialSide} h={dialSide}>
        <icon svg={dialSvg} name={`es-v2/dial/${p.themeKey}`} view={120} size={dialSide} />
      </box>
      <box absolute={{ left: off, top: off }} w={dialSide} h={dialSide} cache loop={live ? spinLoop(period, 1) : undefined}>
        <icon svg={handSvg} name="es-v2/dial-hand" view={120} size={dialSide} />
      </box>
      {showCheck ? (
        <box
          absolute={{ left: art / 2 + 39 * s - badge / 2, top: art / 2 - 40 * s - badge / 2 }}
          w={badge}
          h={badge}
          radius={badge / 2}
          gradient={AURORA_DIAG}
          shadows={p.cardShadow}
          center
          loop={live ? floatLoop(5, 0, 2.5 * s, 1.5) : undefined}
        >
          <icon
            svg='<path d="M5 12.5 L9.5 17 L19 7.5" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>'
            name="es-v2/check"
            view={24}
            size={15 * s}
          />
        </box>
      ) : null}
    </>
  );
}

function FilesBack(ctx: Ctx) {
  const { s, p } = ctx;
  return (
    <>
      {/* Left: document with lines */}
      <Card ctx={ctx} cx={-31} cy={-18} w={46} h={58} rot={-15} delay={0}>
        <col pad={7 * s} gap={4 * s}>
          <Bar s={s} w={19} h={4} gradient={AURORA_DIAG} opacity={0.88} />
          <box h={2 * s} />
          <Bar s={s} w={31} fill={p.line} />
          <Bar s={s} w={27} fill={p.line} />
          <Bar s={s} w={30} fill={p.line} />
          <Bar s={s} w={17} fill={p.line} />
        </col>
      </Card>
      {/* Right: media card with play button */}
      <Card ctx={ctx} cx={31} cy={-18} w={46} h={58} rot={15} delay={-2.4}>
        <col w="full" h="full" align="center" pt={11 * s} px={7 * s} gap={4 * s}>
          <box w={21 * s} h={21 * s} radius={10.5 * s} gradient={AURORA_DIAG} opacity={0.92} center shrink={false}>
            <icon svg='<path d="M9.2 6.8 L16.8 12 L9.2 17.2 Z" fill="#ffffff"/>' name="es-v2/play" view={24} size={15 * s} />
          </box>
          <box h={3 * s} />
          <Bar s={s} w={30} fill={p.line} />
          <Bar s={s} w={22} fill={p.line} />
        </col>
      </Card>
      {/* Center: image card */}
      <Card ctx={ctx} cx={0} cy={-28} w={46} h={58} rot={0} delay={-4.8}>
        <col pad={6 * s} gap={4 * s}>
          <box w={34 * s} h={24 * s} radius={5 * s} gradient={AURORA_DIAG} opacity={0.92} clip={5 * s} shrink={false}>
            <box absolute={{ right: 5 * s, top: 4.5 * s }} w={5 * s} h={5 * s} radius={2.5 * s} fill="#ffffff" opacity={0.85} />
            <box absolute={{ left: 0, bottom: 0 }} w={34 * s} h={14 * s}>
              <icon svg='<path d="M0 11 L11 1.5 L19 8.5 L24 4.5 L34 12.5 L34 14 L0 14 Z" fill="#ffffff" fill-opacity="0.36"/>' name="es-v2/mountains" view={34} size={34 * s} />
            </box>
          </box>
          <box h={1 * s} />
          <Bar s={s} w={26} fill={p.line} />
          <Bar s={s} w={18} fill={p.line} />
        </col>
      </Card>
    </>
  );
}

const APP_GLYPHS = ["circle", "square", "triangle", "circle", "square", "triangle"] as const;

function AppsBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const tile = 26 * s;
  const orbitR = 56 * s;
  const cx = art / 2 - tile / 2;
  const cy = art / 2 - tile / 2;
  return (
    <>
      {APP_GLYPHS.map((shape, i) => {
        const a0 = (i / 6) * TAU;
        const color = BRAND[i % BRAND.length];
        const waveAt = (t: number) => {
          const v = Math.sin(t * 15 * TAU - (i * TAU) / 6);
          return v > 0 ? v * v : 0;
        };
        const restX = orbitR * Math.sin(a0);
        const restY = -orbitR * Math.cos(a0);
        return (
          <box
            key={i}
            absolute={{ left: cx, top: cy }}
            w={tile}
            h={tile}
            radius={7.5 * s}
            fill={p.cardFill}
            border={p.cardBorder}
            borderWidth={Math.max(1, 1.15 * s)}
            shadows={p.cardShadow}
            center
            fadeThrough
            x={live ? undefined : restX}
            y={live ? undefined : restY}
            opacity={live ? undefined : 0.72 + 0.28 * waveAt(0)}
            loop={
              live
                ? sampledRaw(
                    60,
                    (t) => {
                      const a = a0 + t * TAU;
                      const w = waveAt(t);
                      return {
                        x: orbitR * Math.sin(a),
                        y: -orbitR * Math.cos(a),
                        scale: 0.94 + 0.1 * w,
                        opacity: 0.68 + 0.32 * w,
                      };
                    },
                    60,
                  )
                : undefined
            }
          >
            {shape === "circle" ? (
              <box w={10 * s} h={10 * s} radius={5 * s} fill={color} />
            ) : shape === "square" ? (
              <box w={9.5 * s} h={9.5 * s} radius={2.6 * s} fill={color} />
            ) : (
              <icon svg={`<path d="M12 5.2 L19.2 17.6 L4.8 17.6 Z" fill="${color}" stroke-linejoin="round"/>`} name={`es-v2/tri/${i}`} view={24} size={15 * s} />
            )}
          </box>
        );
      })}
    </>
  );
}

function ViewsBack(ctx: Ctx) {
  const { s, p } = ctx;
  const barHeights = [10, 17, 13, 23] as const;
  return (
    <>
      {/* Subtle secondary sheet tucked behind */}
      <Card ctx={ctx} cx={-20} cy={-16} w={48} h={58} rot={-12} delay={-3.2} period={8}>
        <col pad={7 * s} gap={4 * s}>
          <Bar s={s} w={16} h={3.5} fill={p.lineSoft} />
          <Bar s={s} w={28} fill={p.lineSoft} />
          <Bar s={s} w={22} fill={p.lineSoft} />
        </col>
      </Card>
      {/* Main structured report / chart view card */}
      <Card ctx={ctx} cx={-4} cy={-8} w={66} h={74} rot={-4} delay={0} period={7}>
        <col pad={8 * s} gap={5 * s}>
          <col gap={3 * s}>
            <Bar s={s} w={24} h={4} gradient={AURORA_DIAG} opacity={0.9} />
            <Bar s={s} w={36} h={2.5} fill={p.lineSoft} />
          </col>
          <row w="full" h={30 * s} px={6 * s} pb={4 * s} pt={4 * s} gap={5 * s} align="end" justify="between" radius={5 * s} fill={p.insetFill}>
            {barHeights.map((bh, idx) => (
              <box
                key={idx}
                grow={1}
                h={bh * s}
                radius={2 * s}
                fill={idx === 3 ? undefined : idx === 1 ? BRAND[1] : p.line}
                gradient={idx === 3 ? AURORA_VERT : undefined}
                opacity={idx === 1 ? 0.55 : idx === 3 ? 0.92 : 0.85}
              />
            ))}
          </row>
          <col gap={3.5 * s}>
            <Bar s={s} w={44} fill={p.line} />
            <Bar s={s} w={30} fill={p.lineSoft} />
          </col>
        </col>
      </Card>
    </>
  );
}

function SearchBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const lensSide = 96 * s;
  const lensLeft = art / 2 + 4 * s - lensSide / 2;
  const lensTop = art / 2 + 4 * s - lensSide / 2;
  const lensSvg =
    `${auroraSvgDef("es-handle")}` +
    `<path d="M69 69 L86 86" stroke="url(#es-handle)" stroke-width="8" stroke-linecap="round"/>` +
    `<circle cx="44" cy="44" r="33" ${svgColor("fill", p.lensFill)} ${svgColor("stroke", p.lensBorder)} stroke-width="2.8"/>` +
    `<path d="M20.5 34 A 25.5 25.5 0 0 1 34.5 20.3" fill="none" stroke="#ffffff" stroke-opacity="${p.dark ? 0.36 : 0.65}" stroke-width="2.4" stroke-linecap="round"/>`;
  return (
    <>
      <PillRow ctx={ctx} cx={-6} cy={-45} w={64} dotColor={p.line} delay={0} />
      <PillRow ctx={ctx} cx={-10} cy={45} w={52} dotColor={p.line} delay={-3} />
      <box absolute={{ left: lensLeft, top: lensTop }} w={lensSide} h={lensSide} loop={live ? sweepLoop(art) : undefined}>
        <icon svg={lensSvg} name={`es-v2/lens/${p.themeKey}`} view={96} size={lensSide} />
      </box>
    </>
  );
}

function InboxBack(ctx: Ctx) {
  const { art, s, p } = ctx;
  const backW = 92 * s;
  const backH = 26 * s;
  const backSvg = `<path d="M12 12 Q 46 2 80 12 L 88 26 L 4 26 Z" ${svgColor("fill", p.insetFill)} ${svgColor("stroke", p.cardBorder)} stroke-width="1.2"/>`;
  return (
    <>
      {/* Calm quiet card resting behind Stella */}
      <Card ctx={ctx} cx={0} cy={-26} w={62} h={32} r={8} rot={-3} delay={-1.5} period={8} dy={2.4} dRot={1.1}>
        <col w="full" h="full" justify="center" px={9 * s} gap={4 * s}>
          <Bar s={s} w={20} h={3.5} gradient={AURORA_DIAG} opacity={0.78} />
          <Bar s={s} w={38} h={2.5} fill={p.lineSoft} />
        </col>
      </Card>
      {/* Tray back wall */}
      <box absolute={{ left: (art - backW) / 2, top: art / 2 + 12 * s }} w={backW} h={backH}>
        <icon svg={backSvg} name={`es-v2/inbox-back/${p.themeKey}`} view={92} size={backW} />
      </box>
    </>
  );
}

function InboxFront(ctx: Ctx) {
  const { art, s, p } = ctx;
  const w = 96 * s;
  const h = 42 * s;
  const frontSvg =
    `${auroraSvgDef("es-tray")}` +
    `<path d="M6 6 L 28 6 Q 32 6 35 11 Q 40 18 48 18 Q 56 18 61 11 Q 64 6 68 6 L 90 6 Q 94 6 93 11 L 88 33 Q 87 39 80 39 L 16 39 Q 9 39 8 33 L 3 11 Q 2 6 6 6 Z" ${svgColor("fill", p.cardFill)} ${svgColor("stroke", p.cardBorder)} stroke-width="1.25"/>` +
    `<rect x="36" y="26" width="24" height="3.6" rx="1.8" fill="url(#es-tray)" opacity="0.82"/>`;
  return (
    <box absolute={{ left: (art - w) / 2, top: art / 2 + 21 * s }} w={w} h={h}>
      <icon svg={frontSvg} name={`es-v2/inbox-front/${p.themeKey}`} view={96} size={w} />
    </box>
  );
}

function WorkingBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const outerD = 112 * s;
  const innerD = 78 * s;
  const outerR = outerD / 2;
  const innerR = innerD / 2;
  const nodeSize = 14 * s;
  const dotSmall = 7 * s;
  const cx = art / 2;
  const cy = art / 2;

  const nodes = [
    { a0: -38 * DEG, color: BRAND[0], dir: 1 as const, period: 34 },
    { a0: 142 * DEG, color: BRAND[4], dir: 1 as const, period: 34 },
  ];

  return (
    <>
      {/* Quiet concentric orbital tracks */}
      <box
        absolute={{ left: cx - outerR, top: cy - outerR }}
        w={outerD}
        h={outerD}
        radius={outerR}
        border={p.ring}
        borderWidth={Math.max(1, 1.15 * s)}
        borderDash={4.5 * s}
      />
      <box
        absolute={{ left: cx - innerR, top: cy - innerR }}
        w={innerD}
        h={innerD}
        radius={innerR}
        border={p.lineSoft}
        borderWidth={Math.max(1, 1 * s)}
      />
      {/* Two serene orbital nodes on outer track — direct (x,y), 0 rotated layers */}
      {nodes.map((n, idx) => {
        const restX = outerR * Math.sin(n.a0);
        const restY = -outerR * Math.cos(n.a0);
        return (
          <box
            key={idx}
            absolute={{ left: cx - nodeSize / 2, top: cy - nodeSize / 2 }}
            w={nodeSize}
            h={nodeSize}
            radius={nodeSize / 2}
            fill={p.cardFill}
            border={p.cardBorder}
            borderWidth={Math.max(1, 1.1 * s)}
            shadows={p.cardShadow}
            center
            x={live ? undefined : restX}
            y={live ? undefined : restY}
            loop={
              live
                ? sampledRaw(
                    n.period,
                    (t) => {
                      const a = n.a0 + n.dir * t * TAU;
                      return { x: outerR * Math.sin(a), y: -outerR * Math.cos(a) };
                    },
                    48,
                  )
                : undefined
            }
          >
            <box w={5.5 * s} h={5.5 * s} radius={2.75 * s} fill={n.color} opacity={0.9} />
          </box>
        );
      })}
      {/* Quiet inner neutral bead */}
      <box
        absolute={{ left: cx - dotSmall / 2, top: cy - dotSmall / 2 }}
        w={dotSmall}
        h={dotSmall}
        radius={dotSmall / 2}
        fill={p.line}
        x={live ? undefined : innerR * Math.sin(60 * DEG)}
        y={live ? undefined : -innerR * Math.cos(60 * DEG)}
        loop={
          live
            ? sampledRaw(
                48,
                (t) => {
                  const a = 60 * DEG - t * TAU;
                  return { x: innerR * Math.sin(a), y: -innerR * Math.cos(a) };
                },
                48,
              )
            : undefined
        }
      />
    </>
  );
}

function NotificationsBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const arcSide = 120 * s;
  const off = (art - arcSide) / 2;
  const arcsSvg =
    `<path d="M 32 34 A 40 40 0 0 0 32 86" fill="none" ${svgColor("stroke", p.ring)} stroke-width="1.35" stroke-linecap="round"/>` +
    `<path d="M 88 34 A 40 40 0 0 1 88 86" fill="none" ${svgColor("stroke", p.ring)} stroke-width="1.35" stroke-linecap="round"/>` +
    `<path d="M 21 24 A 54 54 0 0 0 21 96" fill="none" ${svgColor("stroke", p.lineSoft)} stroke-width="1.2" stroke-linecap="round"/>` +
    `<path d="M 99 24 A 54 54 0 0 1 99 96" fill="none" ${svgColor("stroke", p.lineSoft)} stroke-width="1.2" stroke-linecap="round"/>`;
  return (
    <>
      <box
        absolute={{ left: off, top: off }}
        w={arcSide}
        h={arcSide}
        fadeThrough
        loop={live ? sampled(6, 0, (w) => ({ scale: 0.97 + 0.05 * w, opacity: 0.58 + 0.42 * w })) : undefined}
      >
        <icon svg={arcsSvg} name={`es-v2/chime-arcs/${p.themeKey}`} view={120} size={arcSide} />
      </box>
      <PillRow ctx={ctx} cx={24} cy={-40} w={50} dotColor={BRAND[1]} delay={0} />
      <PillRow ctx={ctx} cx={-26} cy={42} w={42} dotColor={p.line} delay={-3.5} />
    </>
  );
}

function MeetingsBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const side = 120 * s;
  const off = (art - side) / 2;
  const heights = [10, 18, 28, 16, 0, 0, 0, 16, 28, 18, 10];
  const bars = heights
    .map((h, i) => (h === 0 ? "" : `<rect x="${6 + i * 10.4}" y="${60 - h}" width="3.2" height="${h * 2}" rx="1.6" ${svgColor("fill", i % 2 ? p.lineSoft : p.ring)}/>`))
    .join("");
  return (
    <>
      <box absolute={{ left: off, top: off }} w={side} h={side} fadeThrough loop={live ? sampled(2.4, 0, (w) => ({ scale: 0.96 + 0.06 * w, opacity: 0.7 + 0.3 * w })) : undefined}>
        <icon svg={bars} name={`es-v2/meeting-wave/${p.themeKey}`} view={120} size={side} />
      </box>
      <PillRow ctx={ctx} cx={26} cy={-44} w={52} dotColor={BRAND[2]} delay={0} />
      <PillRow ctx={ctx} cx={-24} cy={44} w={44} dotColor={p.line} delay={-2.4} />
    </>
  );
}

function MailBack(ctx: Ctx) {
  const { s, p } = ctx;
  const flapSvg = `${auroraSvgDef("es-flap")}<path d="M8 10 L42 31 L76 10" fill="none" stroke="url(#es-flap)" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
  return (
    <>
      <PillRow ctx={ctx} cx={-28} cy={-56} w={56} dotColor={BRAND[1]} delay={-1.2} />
      <PillRow ctx={ctx} cx={38} cy={30} w={46} dotColor={BRAND[4]} delay={-3.6} />
      <Card ctx={ctx} cx={0} cy={-24} w={84} h={58} r={10} rot={-4} delay={0}>
        <box absolute={{ left: 0, top: 0 }} w={84 * s} h={42 * s}>
          <icon svg={flapSvg} name="es-v2/mail-flap" view={84} size={84 * s} />
        </box>
        <box absolute={{ left: 12 * s, bottom: 12 * s }}>
          <Bar s={s} w={26} fill={p.line} />
        </box>
      </Card>
    </>
  );
}

function BrowserBack(ctx: Ctx) {
  const { s, p } = ctx;
  return (
    <>
      {/* Secondary tab card tucked behind */}
      <Card ctx={ctx} cx={-18} cy={-22} w={58} h={48} r={9} rot={-11} delay={-3} period={8}>
        <col pad={7 * s} gap={4 * s}>
          <Bar s={s} w={22} h={3} fill={p.lineSoft} />
          <Bar s={s} w={36} h={2.5} fill={p.lineSoft} />
        </col>
      </Card>
      {/* Main mini browser window */}
      <Card ctx={ctx} cx={-4} cy={-8} w={74} h={58} r={9} rot={-4} delay={0} period={7}>
        <row w="full" h={14 * s} px={7 * s} gap={3 * s} align="center" border={p.cardBorder} borderSides={[0, 0, 1, 0]}>
          <box w={3.5 * s} h={3.5 * s} radius={1.75 * s} fill={p.line} />
          <box w={3.5 * s} h={3.5 * s} radius={1.75 * s} fill={p.lineSoft} />
          <box w={3.5 * s} h={3.5 * s} radius={1.75 * s} fill={p.lineSoft} />
          <box grow={1} ml={3 * s} h={5 * s} radius={2.5 * s} fill={p.insetFill} />
        </row>
        <col pad={8 * s} gap={4.5 * s}>
          <box w="full" h={15 * s} radius={4 * s} gradient={AURORA_DIAG} opacity={0.86} />
          <Bar s={s} w={42} fill={p.line} />
          <Bar s={s} w={28} fill={p.lineSoft} />
        </col>
      </Card>
    </>
  );
}

function TrashBack(ctx: Ctx) {
  const { art, s, p } = ctx;
  const w = 104 * s;
  const h = 30 * s;
  const svg = `<path d="M10 14 Q 52 2 94 14 L 100 28 L 4 28 Z" ${svgColor("fill", p.insetFill)} ${svgColor("stroke", p.cardBorder)} stroke-width="1.2"/>`;
  return (
    <box absolute={{ left: (art - w) / 2, top: art * 0.453 }} w={w} h={h}>
      <icon svg={svg} name={`es-v2/trash-back/${p.themeKey}`} view={104} size={w} />
    </box>
  );
}

function TrashFront(ctx: Ctx) {
  const { art, s, p } = ctx;
  const w = 104 * s;
  const h = 48 * s;
  const svg =
    `${auroraSvgDef("es-trash")}` +
    `<path d="M4 4 L 100 4 L 92 40 Q 91 46 84 46 L 20 46 Q 13 46 12 40 Z" ${svgColor("fill", p.cardFill)} ${svgColor("stroke", p.cardBorder)} stroke-width="1.25"/>` +
    `<rect x="2" y="1" width="100" height="7" rx="3.5" ${svgColor("fill", p.rimFill)} ${svgColor("stroke", p.cardBorder)} stroke-width="1.2"/>` +
    `<rect x="38" y="22" width="28" height="4" rx="2" fill="url(#es-trash)" opacity="0.78"/>`;
  return (
    <box absolute={{ left: (art - w) / 2, top: art * 0.595 }} w={w} h={h}>
      <icon svg={svg} name={`es-v2/trash-front/${p.themeKey}`} view={104} size={w} />
    </box>
  );
}

function UnavailableBack(ctx: Ctx) {
  const { s, p } = ctx;
  return (
    <Card ctx={ctx} cx={-14} cy={-12} w={56} h={70} rot={-7} ghost>
      <col pad={8 * s} gap={4 * s}>
        <Bar s={s} w={19} h={4} fill={p.lineSoft} />
        <box h={2 * s} />
        <Bar s={s} w={38} fill={p.lineSoft} />
        <Bar s={s} w={32} fill={p.lineSoft} />
        <Bar s={s} w={35} fill={p.lineSoft} />
      </col>
    </Card>
  );
}

function PreviewBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const badge = 26 * s;
  const refreshSvg =
    `${auroraSvgDef("es-ref")}` +
    `<path d="M18.4 13a5.4 5.4 0 1 1-1.6-3.8" fill="none" stroke="url(#es-ref)" stroke-width="2.1" stroke-linecap="round"/>` +
    `<path d="M17.6 6.6v3.2h-3.2" fill="none" stroke="url(#es-ref)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>`;
  return (
    <>
      <Card ctx={ctx} cx={-14} cy={-12} w={56} h={70} rot={-7}>
        <col pad={7 * s} gap={4 * s}>
          <Bar s={s} w={19} h={4} gradient={AURORA_DIAG} opacity={0.86} />
          <box h={2 * s} />
          <Bar s={s} w={40} fill={p.line} />
          <Bar s={s} w={36} fill={p.line} />
          <Bar s={s} w={39} fill={p.line} />
          <Bar s={s} w={17} fill={p.line} />
        </col>
      </Card>
      <box
        absolute={{ left: art / 2 + 14 * s - badge / 2, top: art / 2 - 44 * s - badge / 2 }}
        w={badge}
        h={badge}
        radius={badge / 2}
        fill={p.cardFill}
        border={p.cardBorder}
        borderWidth={Math.max(1, 1.15 * s)}
        shadows={p.cardShadow}
        center
        loop={live ? floatLoop(5, -1.6, 2.5 * s, 1.5) : undefined}
      >
        <icon svg={refreshSvg} name="es-v2/refresh" view={26} size={badge} />
      </box>
    </>
  );
}

function BlankBack(ctx: Ctx) {
  const { s, p } = ctx;
  return (
    <Card ctx={ctx} cx={-14} cy={-12} w={56} h={70} rot={-7}>
      <col pad={8 * s}>
        <Bar s={s} w={16} h={4} fill={p.lineSoft} />
      </col>
    </Card>
  );
}

function ChangesBack(ctx: Ctx) {
  const { s, p } = ctx;
  const rows = [
    { add: true, w: 30 },
    { add: false, w: 24 },
    { add: true, w: 30 },
    { add: false, w: 24 },
  ] as const;
  return (
    <Card ctx={ctx} cx={-14} cy={-12} w={56} h={70} rot={-7}>
      <col pad={6 * s} gap={2.5 * s}>
        <box pb={3 * s} pl={1 * s}>
          <Bar s={s} w={18} h={4} fill={p.line} />
        </box>
        {rows.map((r, i) => (
          <row key={i} w="full" h={6.5 * s} px={3 * s} gap={3 * s} align="center" radius={2 * s} fill={r.add ? p.diffAddBg : p.diffDelBg}>
            <box w={3 * s} h={3 * s} radius={1 * s} fill={r.add ? BRAND[0] : BRAND[4]} opacity={0.85} shrink={false} />
            <Bar s={s} w={r.w} fill={p.line} />
          </row>
        ))}
      </col>
    </Card>
  );
}

const smoothstep = (a: number, b: number, t: number) => {
  const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
};

const tidyNeat = (t: number) => smoothstep(0.04, 0.28, t) * (1 - smoothstep(0.84, 1, t));

const TIDY_PERIOD = 9;

function tidyLoop(s: number, dx: number, dy: number, dRotDeg: number): Loop {
  return cachedLoop(`td:${s.toFixed(3)}:${dx}:${dy}:${dRotDeg}`, () =>
    sampledRaw(TIDY_PERIOD, (t) => {
      const loose = 1 - tidyNeat(t);
      return { x: dx * s * loose, y: dy * s * loose, rotate: dRotDeg * DEG * loose };
    }, 72),
  );
}

function speckLoop(s: number, dx: number, dy: number): Loop {
  return cachedLoop(`tds:${s.toFixed(3)}:${dx}:${dy}`, () =>
    sampledRaw(TIDY_PERIOD, (t) => {
      const neat = tidyNeat(t);
      return { x: dx * s * neat, y: dy * s * neat, opacity: 1 - neat, scale: 1 - 0.5 * neat };
    }, 72),
  );
}

function sparkleLoop(s: number): Loop {
  return cachedLoop(`tdk:${s.toFixed(3)}`, () =>
    sampledRaw(TIDY_PERIOD, (t) => {
      const neat = tidyNeat((t + 0.94) % 1);
      return { y: -2.5 * s * neat, scale: 0.86 + 0.14 * neat, opacity: 0.55 + 0.45 * neat };
    }, 72),
  );
}

const TIDY_SPECKS = [
  { cx: -60, cy: -46, r: 2.4, dx: -7, dy: -5 },
  { cx: -62, cy: 2, r: 1.8, dx: -8, dy: 3 },
  { cx: 60, cy: -16, r: 2.2, dx: 8, dy: -2 },
  { cx: 50, cy: 20, r: 1.6, dx: 6, dy: 5 },
] as const;

function TidyBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const badge = 18 * s;
  const sparkleSvg =
    `${auroraSvgDef("es-tidy", true)}` +
    `<path d="M12 4.2 C12.5 8.6 13.4 10.6 19.8 12 C13.4 13.4 12.5 15.4 12 19.8 C11.5 15.4 10.6 13.4 4.2 12 C10.6 10.6 11.5 8.6 12 4.2 Z" fill="url(#es-tidy)"/>`;
  return (
    <>
      <Card ctx={ctx} cx={-13} cy={-17} w={52} h={62} r={8} rot={-7} loop={live ? tidyLoop(s, -11, 5, -9) : undefined}>
        <col pad={7 * s} gap={4 * s}>
          <Bar s={s} w={18} h={3.5} fill={p.lineSoft} />
          <Bar s={s} w={34} fill={p.lineSoft} />
          <Bar s={s} w={28} fill={p.lineSoft} />
        </col>
      </Card>
      <Card ctx={ctx} cx={13} cy={-19} w={52} h={62} r={8} rot={6} loop={live ? tidyLoop(s, 12, 3, 10) : undefined}>
        <col pad={7 * s} gap={4 * s}>
          <Bar s={s} w={18} h={3.5} fill={p.lineSoft} />
          <Bar s={s} w={32} fill={p.lineSoft} />
          <Bar s={s} w={36} fill={p.lineSoft} />
        </col>
      </Card>
      <Card ctx={ctx} cx={0} cy={-22} w={56} h={66} r={9} rot={0} loop={live ? tidyLoop(s, 3, -4, -5) : undefined}>
        <col pad={7 * s} gap={4.5 * s}>
          <Bar s={s} w={20} h={4} gradient={AURORA_DIAG} opacity={0.86} />
          <box h={1 * s} />
          <Bar s={s} w={40} fill={p.line} />
          <Bar s={s} w={34} fill={p.line} />
          <Bar s={s} w={38} fill={p.line} />
        </col>
      </Card>
      {TIDY_SPECKS.map((speck, i) => (
        <box
          key={i}
          absolute={{ left: art / 2 + (speck.cx - speck.r) * s, top: art / 2 + (speck.cy - speck.r) * s }}
          w={speck.r * 2 * s}
          h={speck.r * 2 * s}
          radius={speck.r * s}
          fill={p.tickMajor}
          opacity={live ? undefined : 0}
          loop={live ? speckLoop(s, speck.dx, speck.dy) : undefined}
        />
      ))}
      <box
        absolute={{ left: art / 2 + 36 * s - badge / 2, top: art / 2 - 50 * s - badge / 2 }}
        w={badge}
        h={badge}
        center
        loop={live ? sparkleLoop(s) : undefined}
      >
        <icon svg={sparkleSvg} name="es-v2/tidy-sparkle" view={24} size={badge} />
      </box>
    </>
  );
}

const GAME_PERIOD = 3.8;
const GAME_WORLD = 208;
const GAME_HOP = 19;
const GAME_HOP_HALF = 0.1;
const GAME_STILL = 0.26;
const GAME_STEPS = 10;
export const GAME_MARK_X = -15;
const GAME_GROUND_Y = 5;
const GAME_BLOCKS = [
  { x: 39, w: 13, h: 10, coin: false },
  { x: 118, w: 13, h: 15, coin: true },
] as const;

const gameBeat = (x: number) => (x - GAME_MARK_X) / GAME_WORLD;

const gameLift = (t: number) => {
  for (const block of GAME_BLOCKS) {
    const d = (t - gameBeat(block.x)) / GAME_HOP_HALF;
    if (Math.abs(d) < 1) return { up: 1 - d * d, lean: d };
  }
  return { up: 0, lean: 0 };
};

const gameHopPose = (s: number, t: number) => {
  const { up, lean } = gameLift(t);
  const land = Math.max(...GAME_BLOCKS.map((block) => {
    const after = (t - gameBeat(block.x) - GAME_HOP_HALF) / 0.05;
    return after > 0 && after < 1 ? Math.sin(Math.PI * after) : 0;
  }));
  const step = Math.abs(Math.sin(Math.PI * GAME_STEPS * t)) * (1 - up);
  return { y: (-GAME_HOP * up - 1.3 * step + 1.6 * land) * s, rotate: 14 * DEG * lean * up, scale: 1 + 0.03 * up - 0.05 * land };
};

// A resting window lands each loop on the first pose that matches its start or holds still, and wakes it from there. The
// drift (0.01 pt a cycle) keeps every pose its own, so the whole scene lands on the cycle's start and wakes in step.
const gameLoop = (frame: (t: number) => Omit<Frame, "at">): Loop =>
  sampledRaw(GAME_PERIOD, (t) => {
    const pose = frame(t);
    return { ...pose, x: (pose.x ?? 0) + 0.01 * t };
  }, 114);

/** Stella's hop, on the same clock as the level that scrolls under it in `GameBack`. */
export const gameHopLoop = (art: number): Loop =>
  cachedLoop(`gh:${art}`, () => gameLoop((t) => gameHopPose(art / 148, t)));

export const gameHopStill = (art: number) => gameHopPose(art / 148, GAME_STILL);

function gameScrollLoop(s: number, distance: number): Loop {
  return cachedLoop(`gs:${s.toFixed(3)}:${distance}`, () => gameLoop((t) => ({ x: -distance * s * t })));
}

function gameCoinLoop(s: number, beat: number): Loop {
  return cachedLoop(`gc:${s.toFixed(3)}:${beat.toFixed(3)}`, () =>
    gameLoop((t) => {
      const taken = smoothstep(beat - 0.03, beat + 0.03, t);
      return { y: (1.2 * Math.sin(TAU * 3 * t) - 7 * taken) * s, scale: 1 + 0.25 * taken, opacity: 1 - taken };
    }),
  );
}

function gameButtonLoop(): Loop {
  return cachedLoop("gb", () =>
    gameLoop((t) => {
      const press = Math.max(...GAME_BLOCKS.map((block) => {
        const d = (t - gameBeat(block.x) + GAME_HOP_HALF) / 0.045;
        return Math.abs(d) < 1 ? Math.cos((d * Math.PI) / 2) : 0;
      }));
      return { scale: 1 - 0.2 * press };
    }),
  );
}

function GameBack(ctx: Ctx) {
  const { art, s, p, live } = ctx;
  const screenW = 104;
  const screenH = 74;
  const left = -screenW / 2;
  const top = GAME_GROUND_Y + 14 - screenH;
  const ground = GAME_GROUND_Y - top;
  const at = (x: number) => (x - left) * s;
  const world = (distance: number) => ({
    x: live ? undefined : -distance * GAME_STILL * s,
    loop: live ? gameScrollLoop(s, distance) : undefined,
  });
  const padSvg = `<path d="M9.4 3.6 H14.6 Q15.6 3.6 15.6 4.6 V8.4 H19.4 Q20.4 8.4 20.4 9.4 V14.6 Q20.4 15.6 19.4 15.6 H15.6 V19.4 Q15.6 20.4 14.6 20.4 H9.4 Q8.4 20.4 8.4 19.4 V15.6 H4.6 Q3.6 15.6 3.6 14.6 V9.4 Q3.6 8.4 4.6 8.4 H8.4 V4.6 Q8.4 3.6 9.4 3.6 Z" ${svgColor("fill", p.tickMajor)}/>`;
  return (
    <box
      absolute={{ left: art / 2 - 60 * s, top: art / 2 - 64 * s }}
      w={120 * s}
      h={128 * s}
      corners={[16 * s, 16 * s, 34 * s, 16 * s]}
      fill={p.cardFill}
      border={p.cardBorder}
      borderWidth={Math.max(1, 1.15 * s)}
      shadows={p.cardShadow}
    >
      <box absolute={{ left: 8 * s, top: 9 * s }} w={screenW * s} h={screenH * s} radius={10 * s} clip={10 * s} fill={p.screenFill}>
        <box absolute={ZERO_ABS} w={screenW * 3 * s} h={ground * s} {...world(screenW)}>
          {[0, 1, 2].map((copy) => (
            <box key={copy} absolute={{ left: copy * screenW * s, top: 0 }} w={screenW * s} h={ground * s}>
              <box absolute={{ left: 12 * s, top: 13 * s }} w={24 * s} h={5 * s} radius={2.5 * s} fill={p.lineSoft} />
              <box absolute={{ left: 70 * s, top: 22 * s }} w={17 * s} h={5 * s} radius={2.5 * s} fill={p.lineSoft} />
            </box>
          ))}
        </box>
        <box absolute={{ left: 0, top: ground * s }} w={screenW * s} h={(screenH - ground) * s} fill={p.groundFill} />
        <box absolute={ZERO_ABS} w={GAME_WORLD * 2 * s} h={screenH * s} {...world(GAME_WORLD)}>
          {[0, 1].map((copy) => (
            <box key={copy} absolute={{ left: copy * GAME_WORLD * s, top: 0 }} w={GAME_WORLD * s} h={screenH * s}>
              {[8, 47, 86, 125, 164].map((x, i) => (
                <box key={x} absolute={{ left: x * s, top: (ground + (i % 2 ? 8 : 4.5)) * s }} w={(i % 2 ? 9 : 14) * s} h={2.4 * s} radius={1.2 * s} fill={p.line} />
              ))}
              {GAME_BLOCKS.map((block, i) => (
                <Fragment key={block.x}>
                  <box
                    absolute={{ left: at(block.x - block.w / 2), top: (ground - block.h) * s }}
                    w={block.w * s}
                    h={block.h * s}
                    corners={[3 * s, 3 * s, 0, 0]}
                    fill={i === 0 ? BRAND[1] : BRAND[3]}
                  />
                  {block.coin ? (
                    <box
                      absolute={{ left: at(block.x - 3.75), top: (ground - block.h - 20) * s }}
                      w={7.5 * s}
                      h={7.5 * s}
                      radius={3.75 * s}
                      fill={BRAND[4]}
                      loop={live ? gameCoinLoop(s, copy === 0 ? gameBeat(block.x) : 2) : undefined}
                    />
                  ) : null}
                </Fragment>
              ))}
            </box>
          ))}
        </box>
      </box>
      <box absolute={{ left: 11 * s, bottom: 9 * s }} w={28 * s} h={28 * s}>
        <icon svg={padSvg} name={`es-v2/game-pad/${p.themeKey}`} view={24} size={28 * s} />
      </box>
      <box absolute={{ right: 33 * s, bottom: 10 * s }} w={12 * s} h={12 * s} radius={6 * s} fill={p.tickMajor} />
      <box absolute={{ right: 15 * s, bottom: 18 * s }} w={12 * s} h={12 * s} radius={6 * s} fill={BRAND[2]} loop={live ? gameButtonLoop() : undefined} />
    </box>
  );
}

export function MotifArt({ id, motif, layer, art, live }: { id: string; motif: EmptyStateMotif; layer: "back" | "front"; art: number; live: boolean }) {
  const t = useTokens();
  const p = derive(t, "es-rune-paint", makePaint);
  const ctx: Ctx = { art, s: art / 148, p, live, id };

  let content: ReactNode = null;
  if (layer === "front") {
    if (motif === "trash") content = TrashFront(ctx);
    else if (motif === "inbox") content = InboxFront(ctx);
  } else {
    switch (motif) {
      case "files":
        content = FilesBack(ctx);
        break;
      case "apps":
        content = AppsBack(ctx);
        break;
      case "views":
        content = ViewsBack(ctx);
        break;
      case "game":
        content = GameBack(ctx);
        break;
      case "search":
        content = SearchBack(ctx);
        break;
      case "inbox":
        content = InboxBack(ctx);
        break;
      case "working":
        content = WorkingBack(ctx);
        break;
      case "schedule":
        content = ClockDial({ ctx, period: 20 });
        break;
      case "notifications":
        content = NotificationsBack(ctx);
        break;
      case "updates":
        content = ClockDial({ ctx, period: 24, showCheck: true });
        break;
      case "mail":
        content = MailBack(ctx);
        break;
      case "browser":
        content = BrowserBack(ctx);
        break;
      case "trash":
        content = TrashBack(ctx);
        break;
      case "unavailable":
        content = UnavailableBack(ctx);
        break;
      case "preview":
        content = PreviewBack(ctx);
        break;
      case "blank":
        content = BlankBack(ctx);
        break;
      case "meetings":
        content = MeetingsBack(ctx);
        break;
      case "changes":
        content = ChangesBack(ctx);
        break;
      case "tidy":
        content = TidyBack(ctx);
        break;
    }
  }

  if (!content) return null;
  return (
    <box id={id} absolute={ZERO_ABS} w={art} h={art} inert>
      {content}
    </box>
  );
}
