"use client";

import { memo, useMemo, type CSSProperties, type ReactNode } from "react";
import { makeCanvas, makePalette, paintModel, artOf, sizeOf, type Art as BlockArt } from "@stella/looks/block-world/scene/iso";
import { makeCloud, makeIsland, makeIslet } from "@stella/looks/block-world/scene/land";
import { C as OPS_C } from "@stella/looks/command-center/palette";
import { REST as OPS_REST } from "@stella/looks/command-center/programs";
import { CLOCK_VIEW, clockPath } from "@stella/looks/command-center/segments";
import { PAPER as COZY_PAPER, SCENE as COZY_SCENE } from "@stella/looks/cozy-island/palette";
import {
  CLOUD as COZY_CLOUD,
  FLOWER as COZY_FLOWER,
  FRUIT as COZY_FRUIT,
  FRUIT_SPOTS,
  GROUND_H as COZY_GROUND_H,
  MAILBOX as COZY_MAILBOX,
  ORB as COZY_ORB,
  PINE as COZY_PINE,
  SIGN as COZY_SIGN,
  TREE as COZY_TREE,
  cloudSvg,
  flowerSvg,
  fruitSvg,
  groundPaths,
  mailboxSvg,
  orbSvg,
  pineSvg,
  signSvg,
  treeSvg,
  wavePaths,
} from "@stella/looks/cozy-island/scene/art";
import { CLOUDS as HORIZON_CLOUDS, GROUND as HORIZON_GROUND, GROUND_PATH, LAND as HORIZON_LAND, RIDGE_PATHS } from "@stella/looks/horizon/land";
import { skyAt } from "@stella/looks/horizon/sky";
import { ALL_DOODLES } from "@stella/looks/sketchbook/doodles";
import { draw as roughDraw, loop as roughLoop, nib as roughNib, rng as roughRng } from "@stella/looks/sketchbook/rough";
import { FAR_H, FAR_W, gardenArt } from "@stella/looks/spirit-garden/art";
import { BANK, BRANCH, CANOPY, FLOWER as SG_FLOWER, LANTERN, SPRAY, TUFT } from "@stella/looks/spirit-garden/near";
import { PAPER_DAY as SG_PAPER_DAY } from "@stella/looks/spirit-garden/palette";
import { StellaCharacter } from "../stella-character";
import { CHAT, type SkinProps } from "./content";
import { F } from "./kit";

type VPath = {
  d: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  opacity?: number;
  cap?: "butt" | "round" | "square";
  join?: "miter" | "round" | "bevel";
  fillRule?: "nonzero" | "evenodd";
};

function svgUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function VectorLayer({
  paths,
  vw,
  vh,
  w,
  h,
  style,
  preserveAspectRatio = "none",
}: {
  paths: readonly VPath[];
  vw: number;
  vh: number;
  w?: number | string;
  h?: number | string;
  style?: CSSProperties;
  preserveAspectRatio?: string;
}) {
  return (
    <svg
      width={w ?? vw}
      height={h ?? vh}
      viewBox={`0 0 ${vw} ${vh}`}
      preserveAspectRatio={preserveAspectRatio}
      style={{ display: "block", pointerEvents: "none", ...style }}
    >
      {paths.map((p, i) => (
        <path
          key={i}
          d={p.d}
          fill={p.fill ?? "none"}
          stroke={p.stroke ?? "none"}
          strokeWidth={p.strokeWidth}
          strokeLinecap={p.cap}
          strokeLinejoin={p.join}
          fillRule={p.fillRule}
          opacity={p.opacity}
        />
      ))}
    </svg>
  );
}

function SvgImg({ svg, style }: { svg: string; style?: CSSProperties }) {
  const src = useMemo(() => svgUri(svg), [svg]);
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt="" decoding="async" style={{ display: "block", maxWidth: "none", pointerEvents: "none", ...style }} />
  );
}

/* ==========================================================================
   1. HORIZON — Live golden-hour atmospheric sky, sun & layered ridges
   ========================================================================== */

const HORIZON_GOLDEN_MS = Date.UTC(2026, 5, 21, 3, 18, 0); // Golden sunset dusk at 37.8N, -122.4W
const HORIZON_PLACE = { lat: 37.77, lon: -122.42 };

export const HorizonLookSkin = memo(function HorizonLookSkin({ t, w, h }: SkinProps) {
  const tall = h > w;
  const u = tall ? 1.32 : 1.08;
  const sky = useMemo(() => skyAt(HORIZON_GOLDEN_MS, HORIZON_PLACE, false), []);

  const horizonY = h * (tall ? 0.72 : 0.7);
  const landH = h * (tall ? 0.24 : 0.28);
  const landTop = horizonY - landH * 0.56;
  const sunX = w * (tall ? 0.72 : 0.76);
  const sunY = horizonY - h * (tall ? 0.16 : 0.19);
  const airStops = sky.air.map(([at, c]) => `${c} ${(at * 100).toFixed(1)}%`).join(", ");

  const colW = tall ? w - 64 : 620;
  const colLeft = tall ? 32 : 52;
  const fs = 19 * u;

  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", fontFamily: F.manrope, background: sky.ground }}>
      {/* Sky gradient */}
      <div style={{ position: "absolute", left: 0, right: 0, top: 0, height: horizonY + 40, background: `linear-gradient(180deg, ${airStops})` }} />

      {/* Sun glow & disc */}
      <div
        style={{
          position: "absolute",
          left: sunX - 280,
          top: sunY - 220,
          width: 560,
          height: 440,
          borderRadius: "50%",
          background: `radial-gradient(closest-side, ${sky.sun.halo}, rgba(255, 214, 154, 0.24) 48%, transparent 100%)`,
          pointerEvents: "none",
        }}
      />
      <div
        style={{
          position: "absolute",
          left: sunX - 22 * u,
          top: sunY - 22 * u,
          width: 44 * u,
          height: 44 * u,
          borderRadius: "50%",
          background: sky.sun.disc,
          boxShadow: `0 0 ${46 * u}px ${14 * u}px ${sky.sun.halo}`,
        }}
      />

      {/* Drifting wispy atmospheric clouds from Horizon's cloud generator */}
      {HORIZON_CLOUDS.map((c, i) => {
        const cw = c.w * w * (tall ? 1.15 : 1.0);
        const ch = c.h * horizonY * 1.15;
        const cx = ((c.u * w + t * c.speed * 4) % (w + cw)) - cw * 0.5;
        const cy = c.v * horizonY - ch * 0.5;
        return (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            key={i}
            src={c.src}
            alt=""
            decoding="async"
            style={{
              position: "absolute",
              left: cx,
              top: cy,
              width: cw,
              height: ch,
              maxWidth: "none",
              opacity: sky.cloud.alpha * c.density * 0.85,
              pointerEvents: "none",
            }}
          />
        );
      })}

      {/* Layered ridges */}
      <svg
        width={w}
        height={landH}
        viewBox={`0 0 ${HORIZON_LAND.w} ${HORIZON_LAND.h}`}
        preserveAspectRatio="none"
        style={{ position: "absolute", left: 0, top: landTop, display: "block" }}
      >
        {RIDGE_PATHS.map((d, i) => (
          <path key={i} d={d} fill={sky.land[i] ?? sky.ground} opacity={0.94} />
        ))}
      </svg>

      {/* Foreground ground */}
      <svg
        width={w}
        height={Math.max(120, h - (landTop + landH * 0.62))}
        viewBox={`0 0 ${HORIZON_LAND.w} ${HORIZON_GROUND.h}`}
        preserveAspectRatio="none"
        style={{ position: "absolute", left: 0, bottom: 0, display: "block" }}
      >
        <path d={GROUND_PATH} fill={sky.ground} />
      </svg>

      {/* Subtle top-right time / sun badge */}
      <div
        style={{
          position: "absolute",
          right: 28 * u,
          top: 22 * u,
          display: "flex",
          alignItems: "center",
          gap: 12 * u,
          padding: `${7 * u}px ${14 * u}px`,
          borderRadius: 999,
          background: "rgba(18, 30, 52, 0.34)",
          border: "1px solid rgba(255, 255, 255, 0.18)",
          backdropFilter: "blur(18px)",
          color: "rgba(255, 255, 255, 0.92)",
          fontSize: 13.5 * u,
          fontWeight: 560,
        }}
      >
        <span>7:18 PM</span>
        <span style={{ opacity: 0.45 }}>·</span>
        <span>Golden hour</span>
      </div>

      {/* Chat column on frosted horizon glass */}
      <div
        style={{
          position: "absolute",
          left: colLeft,
          top: tall ? 110 : 62,
          bottom: 84 * u,
          width: colW,
          display: "flex",
          flexDirection: "column",
          justifyContent: "flex-end",
          gap: 11 * u,
        }}
      >
        <div
          style={{
            alignSelf: "center",
            fontSize: 13 * u,
            color: "rgba(255, 255, 255, 0.72)",
            textShadow: "0 1px 6px rgba(10, 18, 36, 0.4)",
          }}
        >
          {CHAT.stamp}
        </div>
        {[
          { me: true, text: CHAT.me1 },
          { me: false, text: CHAT.her1 },
          { me: true, text: CHAT.me2 },
          { me: false, text: CHAT.her2 },
        ].map((m, i) => (
          <p
            key={i}
            style={{
              margin: 0,
              alignSelf: m.me ? "flex-end" : "flex-start",
              maxWidth: "82%",
              padding: m.me ? `${9 * u}px ${15 * u}px` : `${11 * u}px ${16 * u}px`,
              borderRadius: 20 * u,
              background: m.me ? "rgba(40, 113, 201, 0.92)" : "rgba(16, 26, 46, 0.56)",
              border: m.me ? "1px solid rgba(255, 255, 255, 0.18)" : "1px solid rgba(255, 255, 255, 0.16)",
              backdropFilter: "blur(20px)",
              color: "#f6f9ff",
              fontSize: fs,
              lineHeight: 1.42,
              boxShadow: "0 12px 30px -12px rgba(6, 12, 26, 0.45)",
            }}
          >
            {m.text}
          </p>
        ))}

        {/* Frosted glass composer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10 * u,
            height: 52 * u,
            marginTop: 8 * u,
            padding: `0 ${8 * u}px 0 ${16 * u}px`,
            borderRadius: 999,
            background: "rgba(15, 24, 44, 0.54)",
            border: "1px solid rgba(255, 255, 255, 0.22)",
            backdropFilter: "blur(22px)",
            color: "rgba(255, 255, 255, 0.65)",
            fontSize: fs * 0.92,
          }}
        >
          <span style={{ flex: 1 }}>{CHAT.placeholder}</span>
          <span
            style={{
              width: 36 * u,
              height: 36 * u,
              borderRadius: "50%",
              background: "#3b82f6",
              color: "#fff",
              display: "grid",
              placeItems: "center",
              fontWeight: 700,
              fontSize: 17 * u,
            }}
          >
            ↑
          </span>
        </div>
      </div>

      {/* Bottom almanac strip */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 48 * u,
          padding: `0 ${26 * u}px`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          background: "rgba(10, 18, 34, 0.64)",
          borderTop: "1px solid rgba(255, 255, 255, 0.12)",
          backdropFilter: "blur(18px)",
          color: "rgba(255, 255, 255, 0.8)",
          fontSize: 13 * u,
          fontWeight: 540,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 18 * u }}>
          <StellaCharacter size={Math.round(20 * u)} />
          <span>Files</span>
          <span>Apps</span>
          <span>Browser</span>
          <span>Search</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 14 * u, opacity: 0.78 }}>
          <span>Sunset 7:42 PM</span>
          {!tall ? <span>· 37.8° N</span> : null}
        </div>
      </div>
    </div>
  );
});

/* ==========================================================================
   2. BLOCK WORLD — Real isometric voxel floating island + pixel bevel UI
   ========================================================================== */

let cachedBlockScene: { island: BlockArt; cloud: BlockArt; islet: BlockArt } | null = null;
function getBlockScene() {
  if (cachedBlockScene) return cachedBlockScene;
  const pal = makePalette(false, 2);
  const land = makeIsland();
  const sz = sizeOf(land.model);
  const canvas = makeCanvas(sz.wide, sz.tall);
  paintModel(land.model, pal, canvas);
  const island = artOf(canvas);

  const cloudModel = makeCloud(7);
  const csz = sizeOf(cloudModel);
  const cc = makeCanvas(csz.wide, csz.tall);
  paintModel(cloudModel, pal, cc);
  const cloud = artOf(cc);

  const isletModel = makeIslet(3, 5);
  const isz = sizeOf(isletModel);
  const ic = makeCanvas(isz.wide, isz.tall);
  paintModel(isletModel, pal, ic);
  const islet = artOf(ic);

  cachedBlockScene = { island, cloud, islet };
  return cachedBlockScene;
}

const BW_MATS = {
  paper: { face: "#f2e7cc", hi: "#fdf7e6", lo: "#cdbb93", edge: "#4a3a26" },
  wood: { face: "#8a5c32", hi: "#b07d48", lo: "#63401f", edge: "#2a1a0c" },
  stone: { face: "#d8d4ca", hi: "#f7f4ec", lo: "#a19c90", edge: "#2b2733" },
  socket: { face: "#bcb7ab", hi: "#8d887d", lo: "#ebe7dd", edge: "#2b2733" },
  grass: { face: "#3f8f38", hi: "#6fc058", lo: "#286627", edge: "#11260e" },
};

function bwBox(m: typeof BW_MATS.paper, u: number): CSSProperties {
  const b = Math.max(2, Math.round(2 * u));
  return {
    background: m.face,
    border: `${b}px solid ${m.edge}`,
    boxShadow: `inset ${b}px ${b}px 0 ${m.hi}, inset ${-b}px ${-b}px 0 ${m.lo}, ${b * 1.5}px ${b * 1.5}px 0 rgba(27, 24, 36, 0.34)`,
    borderRadius: 0,
  };
}

export const BlockWorldLookSkin = memo(function BlockWorldLookSkin({ t, w, h }: SkinProps) {
  const tall = h > w;
  const u = tall ? 1.2 : 1.0;
  const scene = useMemo(getBlockScene, []);
  const bob = Math.sin(t * 1.4) * 5;
  const cloudShift = ((t * 14) % (w + 300)) - 150;

  const islandScale = tall ? 1.12 : 1.18;
  const islandW = scene.island.w * islandScale;
  const islandH = scene.island.h * islandScale;
  const islandLeft = tall ? (w - islandW) / 2 : w - islandW - 56;
  const islandTop = tall ? 115 + bob : (h - islandH) / 2 - 22 + bob;

  const chatW = tall ? w - 64 : 610;
  const chatLeft = tall ? 32 : 42;
  const fs = 19 * u;

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        background: "linear-gradient(180deg, #74b7ea 0%, #8bc6ee 28%, #a6d6f2 58%, #c7e6f5 84%, #dff1f8 100%)",
        fontFamily: F.manrope,
        color: "#2b2733",
      }}
    >
      {/* Pixel sun */}
      <div
        style={{
          position: "absolute",
          left: tall ? w - 160 : w * 0.62,
          top: 96,
          width: 58,
          height: 58,
          background: "#fff5b8",
          border: "4px solid #ffffff",
          boxShadow: "0 0 0 6px rgba(255, 245, 184, 0.32)",
        }}
      />

      {/* Drifting pixel clouds */}
      <div style={{ position: "absolute", left: cloudShift, top: 88, opacity: 0.9 }}>
        <VectorLayer paths={scene.cloud.paths} vw={scene.cloud.w} vh={scene.cloud.h} w={scene.cloud.w * 0.9} h={scene.cloud.h * 0.9} />
      </div>
      <div style={{ position: "absolute", left: w - ((cloudShift * 0.65) % (w + 260)), bottom: 90, opacity: 0.75 }}>
        <VectorLayer paths={scene.cloud.paths} vw={scene.cloud.w} vh={scene.cloud.h} w={scene.cloud.w * 1.1} h={scene.cloud.h * 1.1} />
      </div>

      {/* Distant islet */}
      {!tall ? (
        <div style={{ position: "absolute", right: 24, top: 150 + Math.sin(t * 1.1 + 1) * 4, opacity: 0.92 }}>
          <VectorLayer paths={scene.islet.paths} vw={scene.islet.w} vh={scene.islet.h} w={scene.islet.w * 0.72} h={scene.islet.h * 0.72} />
        </div>
      ) : null}

      {/* Main floating voxel island */}
      <div style={{ position: "absolute", left: islandLeft, top: islandTop }}>
        <VectorLayer paths={scene.island.paths} vw={scene.island.w} vh={scene.island.h} w={islandW} h={islandH} />
      </div>

      {/* Top pixel HUD */}
      <div
        style={{
          position: "absolute",
          left: 22 * u,
          right: 22 * u,
          top: 16 * u,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 * u }}>
          <div style={{ ...bwBox(BW_MATS.stone, u), padding: `${4 * u}px ${8 * u}px`, display: "grid", placeItems: "center" }}>
            <StellaCharacter size={Math.round(22 * u)} />
          </div>
          <div style={{ ...bwBox(BW_MATS.stone, u), padding: `${6 * u}px ${14 * u}px`, fontFamily: F.jersey, fontSize: 22 * u, letterSpacing: "0.02em" }}>
            2:08 PM · OVERWORLD
          </div>
        </div>
        <div style={{ display: "flex", gap: 10 * u }}>
          <div style={{ ...bwBox(BW_MATS.stone, u), padding: `${6 * u}px ${14 * u}px`, fontFamily: F.jersey, fontSize: 21 * u }}>AI</div>
          <div style={{ ...bwBox(BW_MATS.stone, u), padding: `${6 * u}px ${14 * u}px`, fontFamily: F.jersey, fontSize: 21 * u }}>ACCOUNT</div>
        </div>
      </div>

      {/* Left chat log */}
      <div
        style={{
          position: "absolute",
          left: chatLeft,
          bottom: tall ? 116 : 94,
          width: chatW,
          display: "flex",
          flexDirection: "column",
          gap: 12 * u,
        }}
      >
        {[
          { me: true, text: CHAT.me1 },
          { me: false, text: CHAT.her1 },
          { me: true, text: CHAT.me2 },
          { me: false, text: CHAT.her2 },
        ].map((m, i) => (
          <p
            key={i}
            style={{
              margin: 0,
              alignSelf: m.me ? "flex-end" : "flex-start",
              maxWidth: "88%",
              padding: `${10 * u}px ${16 * u}px`,
              ...(m.me ? bwBox(BW_MATS.wood, u) : bwBox(BW_MATS.paper, u)),
              color: m.me ? "#fff8eb" : "#2b2733",
              fontSize: fs,
              lineHeight: 1.4,
            }}
          >
            {m.text}
          </p>
        ))}

        {/* Stone composer */}
        <div
          style={{
            ...bwBox(BW_MATS.stone, u),
            display: "flex",
            alignItems: "center",
            gap: 10 * u,
            height: 52 * u,
            marginTop: 6 * u,
            padding: `0 ${8 * u}px 0 ${14 * u}px`,
            fontSize: fs * 0.92,
            color: "#57505f",
          }}
        >
          <span style={{ ...bwBox(BW_MATS.socket, u), width: 32 * u, height: 32 * u, display: "grid", placeItems: "center", fontWeight: 700, color: "#2b2733" }}>+</span>
          <span style={{ flex: 1 }}>{CHAT.placeholder}</span>
          <span style={{ ...bwBox(BW_MATS.grass, u), padding: `${5 * u}px ${14 * u}px`, color: "#fff", fontFamily: F.jersey, fontSize: 22 * u }}>GO</span>
        </div>
      </div>

      {/* Bottom inventory hotbar */}
      <div
        style={{
          position: "absolute",
          right: tall ? "50%" : 56,
          transform: tall ? "translateX(50%)" : undefined,
          bottom: 20,
          display: "flex",
          gap: 6 * u,
          padding: 6 * u,
          ...bwBox(BW_MATS.stone, u),
        }}
      >
        {["FILES", "APPS", "STELLA", "SEARCH", "WEB"].map((label, i) => (
          <div
            key={label}
            style={{
              ...bwBox(i === 2 ? BW_MATS.paper : BW_MATS.socket, u),
              width: 58 * u,
              height: 48 * u,
              display: "grid",
              placeItems: "center",
              fontFamily: F.jersey,
              fontSize: 17 * u,
              color: "#2b2733",
              outline: i === 2 ? "2px solid #ffffff" : undefined,
            }}
          >
            {label}
          </div>
        ))}
      </div>
    </div>
  );
});

/* ==========================================================================
   3. SKETCHBOOK — Spiral dot-grid notebook, rough ink, doodles & highlighter
   ========================================================================== */

const SKETCH_DAY = {
  paper: "#f3eee0",
  sheet: "#fdfaf0",
  ink: "#27231f",
  pencil: "#8a8275",
  grid: "#cfc7b3",
  margin: "#e38577",
  note: "#ffe97a",
  tape: "#e9dfb8",
  ring: "#77746d",
  ringShine: "#e9e6dd",
  hole: "#bdb49e",
  wash: "#7fb0f2",
};

function makeRoughCardSvg(w: number, h: number, seed: number, fill: string, stroke: string): string {
  const pts = roughLoop(3, 3, w - 6, h - 6, 8, 0.22, 0.02);
  const st = roughDraw(pts, { seed, wander: 1.2, weight: 1.8 });
  const inked = roughNib(st, stroke, 1);
  const poly = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const strokes = inked
    .map((k) => `<path d="${k.d}" fill="none" stroke="${k.stroke ?? stroke}" stroke-width="${k.strokeWidth ?? 1.8}" stroke-linecap="round" opacity="${k.opacity ?? 1}"/>`)
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none"><polygon points="${poly}" fill="${fill}"/>${strokes}</svg>`;
}

export const SketchbookLookSkin = memo(function SketchbookLookSkin({ w, h }: SkinProps) {
  const tall = h > w;
  const u = tall ? 1.24 : 1.05;
  const bindW = tall ? 46 : 58;
  const marginX = tall ? 96 : 168;

  const doodles = useMemo(() => {
    const picks = [0, 3, 6, 9];
    return picks.map((idx, slot) => {
      const fn = ALL_DOODLES[idx % ALL_DOODLES.length]!;
      const marks = fn(17 + slot * 11);
      const paths: VPath[] = [];
      for (const m of marks) {
        if (m.p.length < 2) continue;
        const d = m.p.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
        paths.push({
          d,
          stroke: m.c === 1 ? "#d9482f" : SKETCH_DAY.pencil,
          strokeWidth: (m.w ?? 1.5) * 1.1,
          opacity: (m.o ?? 0.72) * 0.78,
          cap: "round",
          join: "round",
        });
      }
      return paths;
    });
  }, []);

  const paperTile = useMemo(() => {
    const rand = roughRng(42);
    let dots = "";
    for (let y = 12; y < 120; y += 24) for (let x = 12; x < 120; x += 24) dots += `<circle cx="${x}" cy="${y}" r="1.05" fill="${SKETCH_DAY.grid}"/>`;
    let fibres = "";
    for (let i = 0; i < 10; i++) {
      const x = 10 + rand() * 100;
      const y = 10 + rand() * 100;
      fibres += `<path d="M${x.toFixed(1)} ${y.toFixed(1)}l${(4 + rand() * 6).toFixed(1)} ${(-3 + rand() * 6).toFixed(1)}" stroke="#8d8168" stroke-opacity="0.14" stroke-width="0.7"/>`;
    }
    return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">${fibres}${dots}</svg>`);
  }, []);

  const cardBgHer = useMemo(() => svgUri(makeRoughCardSvg(620, 96, 11, SKETCH_DAY.sheet, SKETCH_DAY.ink)), []);
  const cardBgMe = useMemo(() => svgUri(makeRoughCardSvg(560, 88, 23, SKETCH_DAY.note, SKETCH_DAY.ink)), []);

  const ringCount = Math.floor((h - 48) / 46);
  const colW = tall ? w - marginX - 38 : 760;
  const colLeft = tall ? marginX + 18 : Math.max(marginX + 64, (w - colW) / 2);
  const fs = 19.5 * u;

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        backgroundColor: SKETCH_DAY.paper,
        backgroundImage: `url("${paperTile}")`,
        fontFamily: F.playpen,
        color: SKETCH_DAY.ink,
      }}
    >
      {/* Left spiral rings */}
      <div style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: bindW, background: "rgba(39, 35, 31, 0.04)", borderRight: "1px solid rgba(39, 35, 31, 0.08)" }}>
        {Array.from({ length: ringCount }, (_, i) => (
          <div key={i} style={{ position: "absolute", left: 0, top: 28 + i * 46, width: bindW + 12, height: 18 }}>
            <div style={{ position: "absolute", right: 2, top: 3, width: 12, height: 12, borderRadius: "50%", background: SKETCH_DAY.hole, boxShadow: "inset 1px 1px 2px rgba(0,0,0,0.28)" }} />
            <div
              style={{
                position: "absolute",
                left: -6,
                top: 4,
                width: bindW + 12,
                height: 8,
                borderRadius: 6,
                background: `linear-gradient(180deg, ${SKETCH_DAY.ringShine} 0%, ${SKETCH_DAY.ring} 68%, #4d4a44 100%)`,
                boxShadow: "0 2px 3px rgba(0,0,0,0.2)",
              }}
            />
          </div>
        ))}
      </div>

      {/* Red vertical notebook margin line */}
      <div style={{ position: "absolute", left: marginX, top: 0, bottom: 0, width: 2, background: SKETCH_DAY.margin, opacity: 0.62 }} />

      {/* Top index tabs */}
      <div
        style={{
          position: "absolute",
          left: colLeft,
          top: 0,
          display: "flex",
          gap: 10 * u,
        }}
      >
        {[
          { label: "THU, DEC 3", bg: "#f6d8cc", ink: "#9e3d30" },
          { label: "Files", bg: SKETCH_DAY.tape, ink: SKETCH_DAY.ink },
          { label: "Apps", bg: SKETCH_DAY.tape, ink: SKETCH_DAY.ink },
          { label: "Stella", bg: SKETCH_DAY.note, ink: SKETCH_DAY.ink },
          { label: "Search", bg: SKETCH_DAY.tape, ink: SKETCH_DAY.ink },
        ].map((tab, i) => (
          <div
            key={tab.label}
            style={{
              padding: `${8 * u}px ${14 * u}px ${6 * u}px`,
              background: tab.bg,
              border: `2px solid ${SKETCH_DAY.ink}`,
              borderTop: 0,
              borderRadius: `0 0 ${8 * u}px ${8 * u}px`,
              fontFamily: i === 0 ? F.caveat : F.playpen,
              fontSize: (i === 0 ? 18 : 14) * u,
              fontWeight: 600,
              color: tab.ink,
              boxShadow: "2px 2px 0 rgba(39, 35, 31, 0.16)",
            }}
          >
            {tab.label}
          </div>
        ))}
      </div>

      {/* Pencilled margin doodles */}
      {!tall ? (
        <>
          <div style={{ position: "absolute", right: 54, top: 150, width: 92, height: 92 }}>
            <VectorLayer paths={doodles[0]!} vw={100} vh={100} w={92} h={92} />
          </div>
          <div style={{ position: "absolute", right: 64, top: 420, width: 96, height: 96 }}>
            <VectorLayer paths={doodles[1]!} vw={100} vh={100} w={96} h={96} />
          </div>
          <div style={{ position: "absolute", left: 74, top: 340, width: 78, height: 78 }}>
            <VectorLayer paths={doodles[2]!} vw={100} vh={100} w={78} h={78} />
          </div>
          <div style={{ position: "absolute", right: 48, bottom: 150, width: 88, height: 88 }}>
            <VectorLayer paths={doodles[3]!} vw={100} vh={100} w={88} h={88} />
          </div>
        </>
      ) : null}

      {/* Chat bubbles as taped notes & loose sheets */}
      <div
        style={{
          position: "absolute",
          left: colLeft,
          width: colW,
          bottom: 26 * u,
          display: "flex",
          flexDirection: "column",
          gap: 15 * u,
        }}
      >
        <div style={{ alignSelf: "center", fontFamily: F.caveat, fontSize: 22 * u, color: SKETCH_DAY.pencil }}>{CHAT.stamp}</div>
        {[
          { me: true, text: CHAT.me1, tilt: -0.7 },
          { me: false, text: CHAT.her1, tilt: 0.4 },
          { me: true, text: CHAT.me2, tilt: 0.6 },
          { me: false, text: CHAT.her2, tilt: -0.35 },
        ].map((m, i) => (
          <div
            key={i}
            style={{
              position: "relative",
              alignSelf: m.me ? "flex-end" : "flex-start",
              maxWidth: "82%",
              padding: `${15 * u}px ${28 * u}px`,
              backgroundImage: `url("${m.me ? cardBgMe : cardBgHer}")`,
              backgroundSize: "100% 100%",
              backgroundRepeat: "no-repeat",
              transform: `rotate(${m.tilt}deg)`,
              fontSize: fs,
              lineHeight: 1.42,
              color: SKETCH_DAY.ink,
              filter: "drop-shadow(2px 3px 0 rgba(74, 67, 54, 0.16))",
            }}
          >
            {m.me ? (
              <span
                style={{
                  position: "absolute",
                  top: -8 * u,
                  left: "42%",
                  width: 54 * u,
                  height: 16 * u,
                  background: "rgba(233, 223, 184, 0.85)",
                  border: "1px solid rgba(39, 35, 31, 0.14)",
                  transform: "rotate(-3deg)",
                }}
              />
            ) : null}
            {m.text}
          </div>
        ))}

        {/* Sketch composer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12 * u,
            height: 54 * u,
            marginTop: 8 * u,
            padding: `0 ${10 * u}px 0 ${16 * u}px`,
            background: SKETCH_DAY.sheet,
            border: `2px solid ${SKETCH_DAY.ink}`,
            borderRadius: 14 * u,
            boxShadow: "3px 4px 0 rgba(74, 67, 54, 0.18)",
            fontSize: fs * 0.92,
            color: SKETCH_DAY.pencil,
          }}
        >
          <span style={{ flex: 1 }}>{CHAT.placeholder}</span>
          <span
            style={{
              width: 36 * u,
              height: 36 * u,
              borderRadius: 10 * u,
              background: SKETCH_DAY.wash,
              border: `2px solid ${SKETCH_DAY.ink}`,
              color: SKETCH_DAY.ink,
              display: "grid",
              placeItems: "center",
              fontWeight: 700,
              fontSize: 18 * u,
            }}
          >
            ↑
          </span>
        </div>
      </div>
    </div>
  );
});

/* ==========================================================================
   4. COZY ISLAND — Sunlit island, hills, apple trees, ocean & pastel handset
   ========================================================================== */

export const CozyIslandLookSkin = memo(function CozyIslandLookSkin({ t, w, h }: SkinProps) {
  const tall = h > w;
  const u = tall ? 1.16 : 1.0;
  const s = COZY_SCENE.light;
  const p = COZY_PAPER.light;

  const art = useMemo(() => {
    return {
      ground: groundPaths(s, w, "summer"),
      waves: wavePaths(s, w, 0.4, 0.5),
      orb: orbSvg(s),
      cloud0: cloudSvg(s, 0),
      cloud1: cloudSvg(s, 2),
      tree0: treeSvg(s, "summer", 0),
      tree1: treeSvg(s, "summer", 1),
      pine: pineSvg(s, "summer"),
      fruit: fruitSvg(s),
      mailbox: mailboxSvg(s, "summer"),
      sign: signSvg(s, "summer"),
      flower0: flowerSvg(s, p.coral, 0),
      flower1: flowerSvg(s, p.sunny, 1),
      flower2: flowerSvg(s, "#A9DEF3", 2),
    };
  }, [s, w, p.coral, p.sunny]);

  const groundTop = h - COZY_GROUND_H * (tall ? 0.92 : 1);
  const cloudX1 = ((160 + t * 12) % (w + 260)) - 130;
  const cloudX2 = ((760 + t * 8) % (w + 260)) - 130;

  const phoneW = 246;
  const phoneLeft = 28;
  const chatLeft = tall ? 34 : phoneLeft + phoneW + 58;
  const chatW = tall ? w - 68 : Math.min(720, w - chatLeft - 240);
  const fs = 19 * u;

  const appTiles: { label: string; bg: string; lip: string; icon: ReactNode }[] = [
    {
      label: "Files",
      bg: p.tiles[0]!,
      lip: p.tileLips[0]!,
      icon: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
    },
    {
      label: "Apps",
      bg: p.tiles[1]!,
      lip: p.tileLips[1]!,
      icon: (
        <>
          <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
          <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
          <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
          <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
        </>
      ),
    },
    {
      label: "Stella",
      bg: p.tiles[2]!,
      lip: p.tileLips[2]!,
      icon: <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />,
    },
    {
      label: "Search",
      bg: p.tiles[3]!,
      lip: p.tileLips[3]!,
      icon: (
        <>
          <circle cx="11" cy="11" r="6.5" />
          <path d="M16 16l4.5 4.5" />
        </>
      ),
    },
    {
      label: "Schedule",
      bg: p.tiles[4]!,
      lip: p.tileLips[4]!,
      icon: (
        <>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7.5v4.5l3 2" />
        </>
      ),
    },
    {
      label: "Models",
      bg: p.tiles[5]!,
      lip: p.tileLips[5]!,
      icon: <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5" />,
    },
  ];

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        background: `linear-gradient(180deg, ${s.sky[0]} 0%, ${s.sky[1]} 52%, ${s.sky[2]} 100%)`,
        fontFamily: F.island,
        color: p.ink,
      }}
    >
      {/* Sun */}
      <SvgImg svg={art.orb} style={{ position: "absolute", right: tall ? 32 : 96, top: 44, width: COZY_ORB.w * 0.9, height: COZY_ORB.h * 0.9 }} />

      {/* Clouds */}
      <SvgImg svg={art.cloud0} style={{ position: "absolute", left: cloudX1, top: 68, width: COZY_CLOUD.w * 0.85, height: COZY_CLOUD.h * 0.85 }} />
      <SvgImg svg={art.cloud1} style={{ position: "absolute", left: cloudX2, top: 132, width: COZY_CLOUD.w * 0.72, height: COZY_CLOUD.h * 0.72 }} />

      {/* Island ground + ocean */}
      <div style={{ position: "absolute", left: 0, right: 0, top: groundTop, height: COZY_GROUND_H }}>
        <VectorLayer paths={art.ground} vw={w} vh={COZY_GROUND_H} w={w} h={COZY_GROUND_H} />
        <VectorLayer paths={art.waves} vw={w} vh={COZY_GROUND_H} w={w} h={COZY_GROUND_H} style={{ position: "absolute", inset: 0 }} />
      </div>

      {/* Trees, mailbox, sign, flowers */}
      <div style={{ position: "absolute", right: tall ? 8 : 54, bottom: 72, width: COZY_TREE.w, height: COZY_TREE.h }}>
        <SvgImg svg={art.tree0} style={{ width: "100%", height: "100%" }} />
        {FRUIT_SPOTS.map(([fx, fy], i) => (
          <SvgImg key={i} svg={art.fruit} style={{ position: "absolute", left: fx - COZY_FRUIT.w / 2, top: fy - COZY_FRUIT.h / 2, width: COZY_FRUIT.w, height: COZY_FRUIT.h }} />
        ))}
      </div>
      {!tall ? (
        <>
          <SvgImg svg={art.pine} style={{ position: "absolute", right: 230, bottom: 136, width: COZY_PINE.w * 0.86, height: COZY_PINE.h * 0.86 }} />
          <SvgImg svg={art.tree1} style={{ position: "absolute", left: 16, bottom: 88, width: COZY_TREE.w * 0.82, height: COZY_TREE.h * 0.82 }} />
          <SvgImg svg={art.mailbox} style={{ position: "absolute", left: 258, bottom: 108, width: COZY_MAILBOX.w * 0.85, height: COZY_MAILBOX.h * 0.85 }} />
          <SvgImg svg={art.sign} style={{ position: "absolute", right: 266, bottom: 84, width: COZY_SIGN.w * 0.88, height: COZY_SIGN.h * 0.88 }} />
        </>
      ) : null}
      <SvgImg svg={art.flower0} style={{ position: "absolute", right: 174, bottom: 64, width: COZY_FLOWER.w, height: COZY_FLOWER.h }} />
      <SvgImg svg={art.flower1} style={{ position: "absolute", right: 224, bottom: 52, width: COZY_FLOWER.w * 0.9, height: COZY_FLOWER.h * 0.9 }} />
      <SvgImg svg={art.flower2} style={{ position: "absolute", left: tall ? 40 : 326, bottom: 68, width: COZY_FLOWER.w * 0.9, height: COZY_FLOWER.h * 0.9 }} />

      {/* Left pastel Nook-style handset phone (desktop) */}
      {!tall ? (
        <div
          style={{
            position: "absolute",
            left: phoneLeft,
            top: 56,
            width: phoneW,
            padding: 16,
            borderRadius: 34,
            background: p.cream,
            border: `3px solid ${p.lip}`,
            boxShadow: `0 6px 0 ${p.lip}, 0 22px 40px -12px rgba(122, 85, 42, 0.28)`,
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 14, padding: "2px 4px" }}>
            <span style={{ fontSize: 30, fontWeight: 800, letterSpacing: "-0.02em", color: p.ink }}>2:09</span>
            <span style={{ fontSize: 12.5, fontWeight: 700, color: p.inkSoft }}>Thu, Dec 3</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
            {appTiles.map((tile) => (
              <div key={tile.label} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
                <div
                  style={{
                    width: 58,
                    height: 58,
                    borderRadius: 18,
                    background: tile.bg,
                    boxShadow: `0 4px 0 ${tile.lip}`,
                    display: "grid",
                    placeItems: "center",
                    fontSize: 22,
                    color: p.ink,
                  }}
                >
                  <svg width={24} height={24} viewBox="0 0 24 24" fill="none" stroke={p.ink} strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round">
                    {tile.icon}
                  </svg>
                </div>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: p.inkSoft }}>{tile.label}</span>
              </div>
            ))}
          </div>
          <div
            style={{
              marginTop: 16,
              padding: "10px 12px",
              borderRadius: 16,
              background: p.backing,
              border: `1.5px dashed ${p.stitch}`,
              fontSize: 12.5,
              fontWeight: 700,
              color: p.inkSoft,
            }}
          >
            Today · Bike pickup Fri 9:00
          </div>
        </div>
      ) : null}

      {/* Chat cards with cream paper & brown-ink lip */}
      <div
        style={{
          position: "absolute",
          left: chatLeft,
          width: chatW,
          bottom: 28 * u,
          display: "flex",
          flexDirection: "column",
          gap: 13 * u,
        }}
      >
        {[
          { me: true, text: CHAT.me1 },
          { me: false, text: CHAT.her1 },
          { me: true, text: CHAT.me2 },
          { me: false, text: CHAT.her2 },
        ].map((m, i) => (
          <div
            key={i}
            style={{
              position: "relative",
              alignSelf: m.me ? "flex-end" : "flex-start",
              maxWidth: "84%",
              padding: `${11 * u}px ${18 * u}px`,
              borderRadius: 24 * u,
              background: m.me ? p.mint : p.cream,
              color: m.me ? p.mintInk : p.ink,
              border: `2px solid ${m.me ? p.mintLip : p.lip}`,
              boxShadow: `0 4px 0 ${m.me ? p.mintLip : p.lip}, 0 12px 24px -12px rgba(122, 85, 42, 0.25)`,
              fontSize: fs,
              fontWeight: 600,
              lineHeight: 1.4,
            }}
          >
            {!m.me && i === 1 ? (
              <span
                style={{
                  position: "absolute",
                  left: 16,
                  top: -14,
                  padding: "2px 11px",
                  borderRadius: 999,
                  background: p.tag,
                  boxShadow: `0 2px 0 ${p.tagLip}`,
                  color: p.tagInk,
                  fontSize: 12.5 * u,
                  fontWeight: 800,
                }}
              >
                Stella
              </span>
            ) : null}
            {m.text}
          </div>
        ))}

        {/* Cream pill composer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10 * u,
            height: 54 * u,
            marginTop: 6 * u,
            padding: `0 ${9 * u}px 0 ${18 * u}px`,
            borderRadius: 999,
            background: p.cream,
            border: `2px solid ${p.lip}`,
            boxShadow: `0 4px 0 ${p.lip}`,
            color: p.inkSoft,
            fontSize: fs * 0.92,
            fontWeight: 600,
          }}
        >
          <span style={{ flex: 1 }}>{CHAT.placeholder}</span>
          <span
            style={{
              width: 38 * u,
              height: 38 * u,
              borderRadius: "50%",
              background: p.teal,
              boxShadow: `0 3px 0 ${p.tealLip}`,
              color: "#fffbef",
              display: "grid",
              placeItems: "center",
              fontWeight: 800,
              fontSize: 18 * u,
            }}
          >
            ↑
          </span>
        </div>
      </div>
    </div>
  );
});

/* ==========================================================================
   5. SPIRIT GARDEN — Studio Ghibli painted garden, blossoms, lantern & rice paper
   ========================================================================== */

export const SpiritGardenLookSkin = memo(function SpiritGardenLookSkin({ t, w, h }: SkinProps) {
  const tall = h > w;
  const u = tall ? 1.2 : 1.02;
  const art = useMemo(() => gardenArt(false), []);
  const k = Math.max(0.74, Math.min(1.08, Math.min(w / 1400, h / 880)));
  const farScale = Math.max(w / FAR_W, h / FAR_H);

  const colW = tall ? w - 68 : 740;
  const colLeft = (w - colW) / 2;
  const fs = 19 * u;

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        background: `linear-gradient(180deg, ${art.garden.far.sky[0]} 0%, ${art.garden.far.sky[1]} 40%, ${art.garden.far.sky[3]} 70%, ${art.garden.far.meadow[0]} 100%)`,
        fontFamily: F.kiwi,
        color: SG_PAPER_DAY.foreground,
      }}
    >
      {/* Distant painted sky, clouds, hills & meadow */}
      <SvgImg
        svg={art.far}
        style={{
          position: "absolute",
          left: (w - FAR_W * farScale) / 2,
          bottom: 0,
          width: FAR_W * farScale,
          height: FAR_H * farScale,
        }}
      />

      {/* Foreground grassy banks */}
      <SvgImg svg={art.banks[0]} style={{ position: "absolute", left: 0, bottom: 0, width: BANK.w * k * 1.05, height: BANK.h * k * 1.05 }} />
      <SvgImg svg={art.banks[1]} style={{ position: "absolute", right: 0, bottom: 0, width: BANK.w * k * 1.05, height: BANK.h * k * 1.05 }} />

      {/* Stone lantern */}
      <SvgImg
        svg={art.lantern.lit}
        style={{
          position: "absolute",
          left: tall ? 18 : 66 * k,
          bottom: 72 * k,
          width: LANTERN.w * k * 1.22,
          height: LANTERN.h * k * 1.22,
        }}
      />

      {/* Overhead painted oak canopy (left) & cherry blossom branch (right) */}
      <SvgImg svg={art.canopy} style={{ position: "absolute", left: -12, top: -10, width: CANOPY.w * k * 1.04, height: CANOPY.h * k * 1.04 }} />
      <SvgImg svg={art.branch} style={{ position: "absolute", right: -10, top: -6, width: BRANCH.w * k * 1.06, height: BRANCH.h * k * 1.06 }} />
      <SvgImg
        svg={art.sprays[0]!}
        style={{
          position: "absolute",
          left: 190 * k,
          top: -8,
          width: SPRAY.w * k,
          height: SPRAY.h * k,
          transform: `rotate(${Math.sin(t * 1.1) * 2.2}deg)`,
          transformOrigin: "50% 0%",
        }}
      />

      {/* Wildflowers & grass tufts along foreground */}
      <SvgImg svg={art.tufts[0]!} style={{ position: "absolute", left: 20, bottom: -6, width: TUFT.w * k, height: TUFT.h * k }} />
      <SvgImg svg={art.tufts[2]!} style={{ position: "absolute", right: 36, bottom: -8, width: TUFT.w * k * 1.1, height: TUFT.h * k * 1.1 }} />
      <SvgImg svg={art.flowers.daisy.open} style={{ position: "absolute", left: 164 * k, bottom: 18, width: SG_FLOWER.w * k * 0.85, height: SG_FLOWER.h * k * 0.85 }} />
      <SvgImg svg={art.flowers.cosmos.open} style={{ position: "absolute", right: 120 * k, bottom: 26, width: SG_FLOWER.w * k * 0.92, height: SG_FLOWER.h * k * 0.92 }} />

      {/* Drifting cherry blossom petals */}
      {[0, 1, 2, 3, 4, 5].map((i) => {
        const px = ((w * (0.2 + i * 0.14) - t * (16 + i * 3)) % w + w) % w;
        const py = ((90 + i * 110 + t * (14 + i * 2) + Math.sin(t * 1.6 + i) * 18) % (h - 140));
        return (
          <span
            key={i}
            style={{
              position: "absolute",
              left: px,
              top: py,
              width: 10,
              height: 6,
              borderRadius: "60% 40% 60% 40%",
              background: art.garden.petals[i % art.garden.petals.length],
              transform: `rotate(${t * 36 + i * 55}deg)`,
              opacity: 0.85,
            }}
          />
        );
      })}

      {/* Wooden hanging place tags on the left */}
      {!tall ? (
        <div style={{ position: "absolute", left: 32, top: 170, display: "flex", gap: 10 }}>
          {["Files", "Apps", "Stella", "Search"].map((label, i) => (
            <div
              key={label}
              style={{
                width: 54,
                padding: "24px 6px 12px",
                borderRadius: 6,
                background: i === 2 ? "#e5efe1" : "#f7f1df",
                border: "1px solid #c9be9e",
                boxShadow: "0 4px 10px -4px rgba(53, 58, 43, 0.22)",
                textAlign: "center",
                fontSize: 12,
                fontWeight: 500,
                color: SG_PAPER_DAY.foregroundStrong,
                transform: `translateY(${(i % 2) * 14}px) rotate(${Math.sin(t * 1.2 + i) * 1.3}deg)`,
                transformOrigin: "50% 0%",
              }}
            >
              <span style={{ display: "block", width: 6, height: 6, borderRadius: "50%", background: "#9b8c72", margin: "-12px auto 10px" }} />
              {label}
            </div>
          ))}
        </div>
      ) : null}

      {/* Rice-paper & sage chat column */}
      <div
        style={{
          position: "absolute",
          left: colLeft,
          width: colW,
          bottom: 24 * u,
          display: "flex",
          flexDirection: "column",
          gap: 13 * u,
        }}
      >
        <div style={{ alignSelf: "center", fontSize: 13.5 * u, color: "#4e5a47", opacity: 0.8 }}>{CHAT.stamp}</div>
        {[
          { me: true, text: CHAT.me1 },
          { me: false, text: CHAT.her1 },
          { me: true, text: CHAT.me2 },
          { me: false, text: CHAT.her2 },
        ].map((m, i) => (
          <p
            key={i}
            style={{
              margin: 0,
              alignSelf: m.me ? "flex-end" : "flex-start",
              maxWidth: "82%",
              padding: `${11 * u}px ${17 * u}px`,
              borderRadius: 12 * u,
              background: m.me ? "rgba(218, 232, 198, 0.94)" : "rgba(249, 244, 229, 0.94)",
              border: `1px solid ${m.me ? "#b6caa0" : "#d8ceaf"}`,
              color: SG_PAPER_DAY.foregroundStrong,
              fontSize: fs,
              lineHeight: 1.46,
              boxShadow: "0 8px 22px -10px rgba(45, 58, 38, 0.22)",
            }}
          >
            {m.text}
          </p>
        ))}

        {/* Rice-paper composer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10 * u,
            height: 52 * u,
            marginTop: 6 * u,
            padding: `0 ${9 * u}px 0 ${16 * u}px`,
            borderRadius: 999,
            background: "rgba(251, 247, 234, 0.95)",
            border: "1px solid #cfc4a4",
            boxShadow: "0 8px 24px -10px rgba(45, 58, 38, 0.25)",
            fontSize: fs * 0.9,
            color: SG_PAPER_DAY.foregroundWeak,
          }}
        >
          <span style={{ flex: 1 }}>{CHAT.placeholder}</span>
          <span
            style={{
              width: 34 * u,
              height: 34 * u,
              borderRadius: "50%",
              background: SG_PAPER_DAY.primary,
              color: SG_PAPER_DAY.primaryForeground,
              display: "grid",
              placeItems: "center",
              fontWeight: 700,
              fontSize: 16 * u,
            }}
          >
            ↑
          </span>
        </div>
      </div>
    </div>
  );
});

/* ==========================================================================
   6. COMMAND CENTER — Real 90s anime ops console (NERV/MAGI hex radar + clock)
   ========================================================================== */

export const CommandCenterLookSkin = memo(function CommandCenterLookSkin({ t, w, h }: SkinProps) {
  const tall = h > w;
  const u = tall ? 1.12 : 1.0;

  const bayW = tall ? w - 32 : 560;
  const bayH = tall ? 430 : h - 108;
  const scopeTop = 104;
  const scopeBottom = bayH - 134;
  const stepN = Math.floor(t * 10);

  const reticleStill = useMemo(() => OPS_REST.still?.(bayW, bayH, scopeTop, scopeBottom) ?? [], [bayW, bayH, scopeTop, scopeBottom]);
  const reticleLive = useMemo(
    () =>
      OPS_REST.draw({
        w: bayW,
        h: bayH,
        top: scopeTop,
        bottom: scopeBottom,
        n: stepN,
        stage: 2,
        word: "",
        phases: ["ACCEPTED", "ANALYSIS", "ANSWER"],
        flow: [0.3, 0.6, 0.4, 0.8],
        elapsed: 1420,
        chars: 186,
        rate: 42,
        units: 3,
      }),
    [bayW, bayH, scopeTop, scopeBottom, stepN],
  );

  const sec = Math.floor(t) % 60;
  const cs = Math.floor((t % 1) * 100);
  const clockDigits = `04${String(10 + Math.floor(t / 60)).padStart(2, "0")}${String(sec).padStart(2, "0")}`;
  const clockD = useMemo(() => clockPath(clockDigits, true), [clockDigits]);

  const fs = 17.5 * u;

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        background: OPS_C.black,
        color: OPS_C.text,
        fontFamily: F.opsText,
      }}
    >
      {/* Top command bar */}
      <div
        style={{
          height: 50,
          padding: "0 16px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          borderBottom: `2px solid ${OPS_C.orange}`,
          background: OPS_C.panel,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span
            style={{
              padding: "4px 12px",
              background: OPS_C.orange,
              color: "#0a0500",
              fontFamily: F.opsDisplay,
              fontSize: 20,
              fontWeight: 800,
              letterSpacing: "0.06em",
            }}
          >
            STELLA
          </span>
          <span
            style={{
              padding: "4px 12px",
              background: OPS_C.green,
              color: "#051409",
              fontFamily: F.opsDisplay,
              fontSize: 18,
              fontWeight: 800,
              letterSpacing: "0.06em",
            }}
          >
            STANDBY <span style={{ fontFamily: F.opsKanji }}>待機</span>
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 16, fontFamily: F.opsDisplay, fontSize: 18, color: OPS_C.amber, letterSpacing: "0.08em" }}>
          {!tall ? <span style={{ color: OPS_C.orangeDim }}>SCHEDULE · AI · ACCOUNT</span> : null}
          <span style={{ fontSize: 24, fontWeight: 800 }}>16:10:{String(sec).padStart(2, "0")}</span>
        </div>
      </div>

      {/* Main split: Transmission log + Telemetry bay */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 50,
          bottom: 46,
          display: "grid",
          gridTemplateColumns: tall ? "1fr" : `1fr ${bayW}px`,
          gridTemplateRows: tall ? `${bayH}px 1fr` : "1fr",
        }}
      >
        {/* Right (or top on mobile) Telemetry Bay */}
        <div
          style={{
            order: tall ? 0 : 1,
            position: "relative",
            borderLeft: tall ? 0 : `2px solid ${OPS_C.orange}`,
            borderBottom: tall ? `2px solid ${OPS_C.orange}` : 0,
            padding: 14,
            background: OPS_C.black,
            overflow: "hidden",
          }}
        >
          {/* Mission Clock box */}
          <div style={{ border: `1.5px solid ${OPS_C.orange}`, padding: "8px 12px", background: OPS_C.panel }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontFamily: F.opsDisplay, fontSize: 12, color: OPS_C.orange, letterSpacing: "0.1em", marginBottom: 4 }}>
              <span>MISSION CLOCK // LIVE</span>
              <span style={{ fontFamily: F.opsKanji }}>予定時刻</span>
            </div>
            <svg width="100%" height={50} viewBox={`0 0 ${CLOCK_VIEW[0]} ${CLOCK_VIEW[1]}`} preserveAspectRatio="xMinYMid meet">
              <path d={clockD} fill={OPS_C.amber} />
            </svg>
          </div>

          {/* MAGI Hex Radar Scope */}
          <div style={{ position: "relative", height: Math.max(180, scopeBottom - scopeTop), marginTop: 10, border: `1px solid ${OPS_C.rule}`, overflow: "hidden" }}>
            <div style={{ position: "absolute", left: 8, top: 6, zIndex: 2, padding: "2px 8px", background: OPS_C.orange, color: "#0a0500", fontFamily: F.opsDisplay, fontSize: 12, fontWeight: 800 }}>
              RN-60 // SCAN <span style={{ fontFamily: F.opsKanji }}>待機</span>
            </div>
            <VectorLayer paths={reticleStill} vw={bayW} vh={bayH} w={bayW} h={bayH} style={{ position: "absolute", left: 0, top: -scopeTop }} />
            <VectorLayer paths={reticleLive} vw={bayW} vh={bayH} w={bayW} h={bayH} style={{ position: "absolute", left: 0, top: -scopeTop }} />
          </div>

          {/* Bottom telemetry tiles */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 10 }}>
            <div style={{ border: `1.5px solid ${OPS_C.orange}`, padding: "8px 10px", background: OPS_C.panel }}>
              <div style={{ fontFamily: F.opsDisplay, fontSize: 12, color: OPS_C.orange, letterSpacing: "0.08em" }}>
                UNITS <span style={{ fontFamily: F.opsKanji, color: OPS_C.orangeDim }}>稼働任務</span>
              </div>
              <div style={{ marginTop: 6, fontFamily: F.opsDisplay, fontSize: 22, color: OPS_C.green }}>03 ACTIVE</div>
            </div>
            <div style={{ border: `1.5px solid ${OPS_C.orange}`, padding: "8px 10px", background: OPS_C.panel }}>
              <div style={{ fontFamily: F.opsDisplay, fontSize: 12, color: OPS_C.orange, letterSpacing: "0.08em" }}>
                REPLY <span style={{ fontFamily: F.opsKanji, color: OPS_C.orangeDim }}>応答解析</span>
              </div>
              <div style={{ marginTop: 6, fontFamily: F.opsDisplay, fontSize: 22, color: OPS_C.amber }}>
                00:01.{String(cs).padStart(2, "0")}
              </div>
            </div>
          </div>
        </div>

        {/* Left Transmission Log */}
        <div
          style={{
            order: tall ? 1 : 0,
            display: "flex",
            flexDirection: "column",
            padding: "14px 20px 16px",
            background: OPS_C.black,
            minHeight: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              paddingBottom: 10,
              borderBottom: `1px solid ${OPS_C.rule}`,
              fontFamily: F.opsDisplay,
              letterSpacing: "0.08em",
            }}
          >
            <span style={{ color: OPS_C.orange, fontSize: 17, fontWeight: 700 }}>
              01 TRANSMISSION LOG <span style={{ fontFamily: F.opsKanji, color: OPS_C.orangeDim }}>通信記録</span>
            </span>
            <span style={{ color: OPS_C.textWeak, fontSize: 13 }}>CH-01 // SEQ 0041</span>
          </div>

          <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "flex-end", gap: 14 * u, padding: "14px 0" }}>
            {[
              { me: true, tag: "OPERATOR", time: "16:10:04", text: CHAT.me1 },
              { me: false, tag: "STELLA", time: "16:10:05 · 0142 TOK", text: CHAT.her1 },
              { me: true, tag: "OPERATOR", time: "16:10:12", text: CHAT.me2 },
              { me: false, tag: "STELLA", time: "16:10:13 · 0084 TOK", text: CHAT.her2 },
            ].map((m, i) => (
              <div key={i} style={{ borderLeft: `2px solid ${m.me ? OPS_C.orange : OPS_C.green}`, paddingLeft: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
                  <span
                    style={{
                      padding: "1px 8px",
                      background: m.me ? OPS_C.orange : OPS_C.green,
                      color: "#050505",
                      fontFamily: F.opsDisplay,
                      fontSize: 13,
                      fontWeight: 800,
                      letterSpacing: "0.06em",
                    }}
                  >
                    {m.tag}
                  </span>
                  <span style={{ fontFamily: F.mono, fontSize: 12, color: OPS_C.textWeak }}>{m.time}</span>
                </div>
                <p style={{ margin: 0, fontSize: fs, lineHeight: 1.45, color: OPS_C.text }}>{m.text}</p>
              </div>
            ))}
          </div>

          {/* Command composer */}
          <div style={{ display: "flex", alignItems: "stretch", height: 48, border: `1.5px solid ${OPS_C.orange}`, background: OPS_C.well }}>
            <div style={{ flex: 1, display: "flex", alignItems: "center", padding: "0 14px", color: OPS_C.textWeak, fontSize: fs * 0.9 }}>
              {CHAT.placeholder}
            </div>
            <div
              style={{
                padding: "0 20px",
                background: OPS_C.orange,
                color: "#0a0500",
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontFamily: F.opsDisplay,
                fontSize: 17,
                fontWeight: 800,
                letterSpacing: "0.06em",
              }}
            >
              SEND | <span style={{ fontFamily: F.opsKanji }}>送信</span>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom function key bar */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 46,
          padding: "0 16px",
          borderTop: `1.5px solid ${OPS_C.orange}`,
          background: OPS_C.panel,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          fontFamily: F.opsDisplay,
        }}
      >
        <div style={{ display: "flex", gap: 8 }}>
          {[
            ["F1", "FILES"],
            ["F2", "APPS"],
            ["F3", "STELLA"],
            ["F4", "SEARCH"],
          ].map(([fn, label]) => (
            <span
              key={fn}
              style={{
                padding: "4px 10px",
                border: `1px solid ${OPS_C.key}`,
                background: OPS_C.panelUp,
                fontSize: 13.5,
                letterSpacing: "0.06em",
              }}
            >
              <strong style={{ color: OPS_C.orange, marginRight: 6 }}>{fn}</strong>
              {label}
            </span>
          ))}
        </div>
        {!tall ? <span style={{ fontSize: 12.5, color: OPS_C.textWeak, letterSpacing: "0.1em" }}>DIRECTIVE 0041 // OPS-01</span> : null}
      </div>
    </div>
  );
});

export type OnboardingLookExports = {
  HorizonLookSkin: typeof HorizonLookSkin;
  BlockWorldLookSkin: typeof BlockWorldLookSkin;
  SketchbookLookSkin: typeof SketchbookLookSkin;
  CozyIslandLookSkin: typeof CozyIslandLookSkin;
  SpiritGardenLookSkin: typeof SpiritGardenLookSkin;
  CommandCenterLookSkin: typeof CommandCenterLookSkin;
};
export const ONBOARDING_LOOKS_READY = true as const;
export type _KeepReactNode = ReactNode;
