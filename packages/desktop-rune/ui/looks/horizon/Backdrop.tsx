import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTheme } from "@/context/theme-context";
import type { HostElement } from "../../../host/reconciler";
import type { Drag } from "../../../host/rune-jsx/props";
import { useDocumentVisible } from "../../shared/hooks/use-document-visible";
import { useWindowFocus } from "../../shared/hooks/use-window-focus";
import { useLocale } from "../../shared/i18n";
import { useReducedMotion } from "../../shared/lib/interface-preferences";
import { useLookText, useSceneTick, wakeScene } from "../seams";
import { fold, siderealAt, sunAt, sunDay } from "./astro";
import { DUSK_MS, duskEnds, easeWithDusk, holdStill, now, onClockJump, place, scrubbed, setScrub, setWantsDark, settle, skyNow } from "./clock";
import { clamp, hex, lab, mix, smooth } from "./colour";
import { CLOUDS, GROUND, GROUND_PATH, LAND, RIDGE_BASES, RIDGE_PATHS } from "./land";
import { fitPlan, FOOT, planOf } from "./plan";
import { rest } from "./rest";
import type { Sky } from "./sky";
import { field, figureLines, figureNear, galaxy, type Field, type View } from "./stars";
import { moonName, WORDS } from "./text";

const DAY = 86_400_000;
const TAU = Math.PI * 2;
const SPARKS = 8;
/** How dark the sky must be (its depth) before its stars can be joined into a figure. */
const FIGURE_DEPTH = 2.2;
const FIGURE_MS = 1500;
const BLANK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>`;
const FULL = { left: 0, top: 0, right: 0, bottom: 0 };
const ORIGIN = { left: 0, top: 0 };

type Geo = { w: number; h: number; horizon: number; landTop: number; landH: number; ground: number; cx: number; rx: number; ry: number };

/** How near the horizon the sun is (degrees either side) while the sky changes visibly inside a minute. */
const TWILIGHT = 12;
/** The ground deepens toward the window's foot, so it reads as land falling away rather than a bar. */
const DEPTH = "#00000047";
/** How high the ground's crest stands over the strip's one row. */
const CREST = 86;

/** The sun and moon cross the open sky beside the conversation, so the dome is centred there. */
function geoOf(w: number, h: number): Geo {
  const p = planOf(w);
  const ground = h - CREST - (p.wide ? 0 : FOOT);
  const horizon = Math.min(Math.round(h * 0.85), ground - 54);
  const landH = (h - horizon) / (1 - LAND.sea / LAND.h);
  return { w, h, horizon, landTop: h - landH, landH, ground, cx: (p.field + w) / 2, rx: Math.max(120, (w - p.field) / 2 - 44), ry: horizon - 86 };
}

/** The moon's disc: its lit part turned toward the sun, the rest faintly lit by the Earth at night. */
function moonSvg(lit: number, turn: number, night: number, low: number) {
  const r = 20;
  const bulge = Math.abs(1 - 2 * lit) * r;
  const face = low > 0.5 ? "#ffe2b4" : "#f6f3ea";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-24 -24 48 48"><defs><clipPath id="l"><path transform="rotate(${turn.toFixed(1)})" d="M0 ${-r}A${r} ${r} 0 0 1 0 ${r}A${bulge.toFixed(2)} ${r} 0 0 ${lit > 0.5 ? 1 : 0} 0 ${-r}Z"/></clipPath><radialGradient id="g" cx="0.42" cy="0.38" r="0.7"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="${face}"/></radialGradient></defs><circle r="${r}" fill="#8fa2d8" opacity="${(0.16 * night).toFixed(3)}"/><g clip-path="url(#l)"><circle r="${r}" fill="url(#g)"/><g fill="#7f89a6" opacity="0.26"><ellipse cx="-6" cy="-6" rx="6.5" ry="5"/><ellipse cx="4.5" cy="-10" rx="4" ry="2.8"/><ellipse cx="7" cy="2" rx="4.6" ry="6"/><ellipse cx="-8" cy="6.5" rx="3.6" ry="2.6"/><ellipse cx="-1" cy="11" rx="3" ry="2"/></g></g></svg>`;
}

type Grab = { body: "sun" | "moon"; x: number; y: number; dec: number; hour: number; turned: number; from: number; moved: boolean };

type Scene = {
  geo: Geo;
  sky: Sky;
  stars: Field;
  view: View;
  drift: number[];
  nudge: number[];
  sent: Record<string, string>;
  grab: Grab | null;
  /** The frame loop of a drag's return to now. */
  home: number;
  home2: number;
  /** Twilight's change of mode under way: when it ends, the land's colours it began from, and whether the far side's first paint is still waiting. */
  dusk: { ends: number; land: string[]; ground: string; held: boolean } | null;
  figure: { stars: number[]; name: string; at: number } | null;
  timers: Record<string, ReturnType<typeof setTimeout>>;
  plays: Record<string, number>;
  lastTint: number;
};

export function Backdrop() {
  const { colorMode } = useTheme();
  const locale = useLocale();
  const words = useLookText(WORDS);
  const visible = useDocumentVisible();
  const focused = useWindowFocus();
  const resting = useSyncExternalStore(rest.subscribe, rest.resting, rest.resting);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  const els = useRef<Record<string, HostElement | null>>({}).current;
  const binds = useRef<Record<string, (el: unknown) => void>>({}).current;
  const bind = (name: string) => (binds[name] ??= (el) => void (els[name] = el as HostElement | null));
  const scene = useRef<Scene | null>(null);
  const said = useRef({ words, clock: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }) });
  said.current.words = words;

  useLayoutEffect(() => {
    said.current.clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  }, [locale]);

  const put = (name: string, props: Record<string, unknown>) => {
    const s = scene.current;
    const el = els[name];
    if (!s || !el) return;
    const next = JSON.stringify(props);
    if (s.sent[name] === next) return;
    s.sent[name] = next;
    el.set(props);
  };

  const bodyAt = (g: Geo, body: { x: number; y: number }) => [g.cx + body.x * g.rx, g.horizon - body.y * g.ry] as const;

  /** The land, which the engine redraws rather than springs: through twilight's change of mode its colours follow the same curve here. */
  const paintLand = () => {
    const s = scene.current;
    if (!s) return 0;
    const g = s.geo;
    const left = s.dusk ? s.dusk.ends - performance.now() : 0;
    const from = left > 0 ? s.dusk : null;
    const beat = ((DUSK_MS - left) / DUSK_MS) * 7.3;
    const t = 1 - (1 + beat) * Math.exp(-beat);
    const shade = (was: string, is: string) => (from ? hex(mix(lab(was), lab(is), t)) : is);
    RIDGE_PATHS.forEach((d, i) => put(`ridge${i}`, { absolute: { left: 0, top: g.landTop }, w: g.w, h: g.landH, paths: [{ d, fill: shade(from?.land[i] ?? "", s.sky.land[i]!) }] }));
    put("ground", { absolute: { left: 0, top: g.ground - GROUND.swell }, w: g.w, paths: [{ d: GROUND_PATH, fill: shade(from?.ground ?? "", s.sky.ground) }] });
    put("depth", { absolute: { left: 0, top: g.ground + GROUND.swell }, w: g.w, h: g.h - g.ground - GROUND.swell, gradient: { angle: 180, stops: [[0, "#00000000"], [1, DEPTH]] } });
    return left;
  };

  const glideLand = () => {
    const s = scene.current;
    if (s && paintLand() > 0) s.home2 = requestAnimationFrame(glideLand);
  };

  /** Lays the whole sky out for the clock's moment. */
  const paint = () => {
    const s = scene.current;
    if (!s) return;
    const g = s.geo;
    if (!s.grab && scrubbed() === 0) settle();
    else if (performance.now() - s.lastTint > 450) {
      s.lastTint = performance.now();
      settle(true);
    }
    // The engine reads the colours' spring as it draws the frame, so the first paint of the far
    // side waits until the app's own quick spring, set as its tokens change, is behind it.
    const ends = duskEnds();
    if (ends > performance.now() && s.dusk?.ends !== ends) {
      s.dusk = { ends, land: s.sky.land, ground: s.sky.ground, held: true };
      s.timers.dusk = setTimeout(() => {
        if (s.dusk) s.dusk.held = false;
        easeWithDusk();
        paint();
        glideLand();
      }, 50);
    }
    if (s.dusk?.held) return;
    const sky = (s.sky = skyNow());
    const ink = sky.dark ? "#f3f6ff" : "#0c2146";
    const [sx, sy] = bodyAt(g, sky.sun);
    const [mx, my] = bodyAt(g, sky.moon);

    // Stops land on whole points: the engine draws a gradient in bands, and a band edge between pixels leaves a hairline.
    put("air", { fill: sky.air[2]![1], gradient: { angle: 180, stops: [...sky.air.map(([at, c]) => [Math.round(at * g.horizon) / g.h, c]), [1, sky.air[5]![1]]] } });
    put("belt", sky.belt ? { opacity: 1, radial: { center: [1 - sx / g.w, g.horizon / g.h], radius: [g.w * 0.9, g.h * 0.3], stops: sky.belt } } : { opacity: 0 });
    put("glow", sky.glow ? { opacity: 1, radial: { center: [sx / g.w, g.horizon / g.h], radius: [Math.max(g.w, 700) * sky.glow.rx, g.h * sky.glow.ry], stops: sky.glow.stops } } : { opacity: 0 });
    put("glare", sky.glare ? { opacity: 1, radial: { center: [sx / g.w, sy / g.h], radius: g.horizon * 0.62, stops: sky.glare } } : { opacity: 0 });

    const r = 15 + 5 * (1 - smooth(0, 12, sky.alt));
    put("sun", { x: sx - r, y: sy - r, w: r * 2, h: r * 2, radius: r, fill: sky.sun.disc, opacity: sky.sun.show, shadows: [{ x: 0, y: 0, blur: 14, spread: 1, color: `${sky.sun.halo}cc` }, { x: 0, y: 0, blur: 70, spread: 12, color: `${sky.sun.halo}55` }] });
    put("sunGrab", { x: sx - 36, y: Math.min(sy, g.horizon - 10) - 36, inert: sky.alt < -12 && s.grab?.body !== "sun" });

    const night = 1 - sky.day;
    put("moonHalo", { x: mx - 170, y: my - 170, opacity: sky.moon.glow, radial: { center: [0.5, 0.5], radius: 170, stops: [[0, "#cfdcff40"], [0.14, "#b9caff26"], [0.4, "#9db4ff0d"], [1, "#9db4ff00"]] } });
    put("moon", { x: mx - 24, y: my - 24, opacity: sky.moon.show, svg: moonSvg(sky.moon.lit, (Math.atan2(sy - my, sx - mx) * 180) / Math.PI, night, 1 - smooth(2, 14, sky.moon.alt)) });
    put("moonGrab", { x: mx - 32, y: my - 32, inert: sky.moon.show < 0.2 && s.grab?.body !== "moon" });

    const view = (s.view = { w: g.w, horizon: g.horizon, lat: place().lat, lst: siderealAt(sky.ms, place()) });
    const stars = (s.stars = field(view, sky.depth, SPARKS));
    put("stars", { paths: stars.paths });
    for (let i = 0; i < SPARKS; i++) {
      const star = stars.bright[i];
      put(`spark${i}`, star ? { x: star.x - star.size / 2, y: star.y - star.size / 2, w: star.size, h: star.size, radius: star.size / 2, fill: star.colour, opacity: star.glow, shadows: [{ x: 0, y: 0, blur: 9, spread: 1, color: `${star.colour}66` }] } : { opacity: 0 });
    }
    const band = smooth(4.3, 6.2, sky.depth) * 0.85;
    put("galaxy", band > 0.01 ? { opacity: band, svg: galaxy(view) } : { opacity: 0 });

    const sky0 = Math.max(g.w, 760);
    CLOUDS.forEach((c, i) => {
      const w = c.w * sky0;
      const h = c.h * g.horizon;
      const top = c.v * g.horizon - h / 2;
      const span = g.w + w;
      const x = ((((c.u * span + s.drift[i]! + s.nudge[i]!) % span) + span) % span) - w;
      const dx = sx - (x + w / 2);
      const dy = sy - (top + h / 2);
      const far = Math.hypot(dx, dy) || 1;
      put(`cloud${i}`, { x, y: top, w, h: h + 10, opacity: sky.cloud.alpha * c.density });
      put(`shade${i}`, { w, h, tint: sky.cloud.shade });
      put(`lit${i}`, { w, h, x: (dx / far) * 4, y: (dy / far) * 5, tint: sky.cloud.lit });
    });

    const clear = `${sky.mist.slice(0, 7)}00`;
    paintLand();
    RIDGE_PATHS.forEach((_, i) => {
      put(`mist${i}`, { absolute: { left: 0, top: g.landTop + ((RIDGE_BASES[i]! + 4) / LAND.h) * g.landH }, w: g.w, h: (46 / LAND.h) * g.landH, gradient: { angle: 180, stops: [[0, clear], [1, sky.mist]] } });
    });

    if (s.grab || scrubbed() !== 0) {
      const body = s.grab?.body === "moon" ? sky.moon : sky.sun;
      const [bx, by] = bodyAt(g, body);
      const lat = place().lat;
      const side = lat >= 0 ? 1 : -1;
      const dec = s.grab?.dec ?? sky.sun.dec;
      let d = "";
      for (let deg = -180; deg < 180; deg += 3) {
        const at = (h: number) => [g.cx + side * Math.cos(dec) * Math.sin(h) * g.rx, g.horizon - (Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(h)) * g.ry] as const;
        const a = at((deg * Math.PI) / 180);
        const b = at(((deg + 1.3) * Math.PI) / 180);
        if (a[1] < g.horizon + 4) d += `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`;
      }
      const real = sunAt(sky.ms - scrubbed(), place());
      const [nx, ny] = bodyAt(g, { x: side * Math.cos(real.dec) * Math.sin(real.hour), y: Math.sin(real.alt) });
      const here = s.grab?.body === "moon" ? "" : `M${(nx - 5).toFixed(1)} ${ny.toFixed(1)}a5 5 0 1 0 10 0a5 5 0 1 0 -10 0`;
      put("arc", { opacity: 1, paths: [{ d, stroke: ink, strokeWidth: 1.1, cap: "round", opacity: 0.42 }, ...(here ? [{ d: here, stroke: ink, strokeWidth: 1.2, opacity: 0.7 }] : [])] });
      put("when", { x: clamp(bx - 70, 8, g.w - 148), y: Math.max(54, Math.min(by, g.horizon - 14) - 58) });
      put("whenText", { opacity: 1, color: ink, spans: [{ t: said.current.clock.format(sky.ms) }] });
    } else {
      put("arc", { opacity: 0 });
      put("whenText", { opacity: 0 });
    }

    if (s.figure && sky.depth <= FIGURE_DEPTH) s.figure = null;
    if (s.figure) drawFigure(clamp((performance.now() - s.figure.at) / FIGURE_MS));
    else hideFigure();
  };

  const drawFigure = (progress: number) => {
    const s = scene.current;
    if (!s?.figure) return;
    const lines = figureLines(s.view, s.figure.stars);
    let d = "";
    let ends = "";
    let cx = 0;
    let top = Infinity;
    lines.forEach(([ax, ay, bx, by], i) => {
      const p = smooth(0, 1, clamp(progress * (lines.length * 0.45 + 1) - i * 0.45));
      cx += (ax + bx) / 2 / lines.length;
      top = Math.min(top, ay, by);
      if (p <= 0) return;
      d += `M${ax.toFixed(1)} ${ay.toFixed(1)}L${(ax + (bx - ax) * p).toFixed(1)} ${(ay + (by - ay) * p).toFixed(1)}`;
      ends += `M${ax.toFixed(1)} ${ay.toFixed(1)}h.01`;
      if (p >= 1) ends += `M${bx.toFixed(1)} ${by.toFixed(1)}h.01`;
    });
    put("figure", { opacity: 1, paths: d ? [{ d, stroke: "#c8d6ff", strokeWidth: 1, cap: "round", opacity: 0.62 }, { d: ends, stroke: "#dfe8ff", strokeWidth: 7, cap: "round", opacity: 0.2 }] : [] });
    put("figureAt", { x: clamp(cx - 110, 8, s.geo.w - 228), y: Math.max(56, top - 34) });
    put("figureName", { opacity: progress >= 1 ? 0.86 : 0, spans: [{ t: s.figure.name.toUpperCase() }] });
  };

  const hideFigure = () => {
    put("figure", { opacity: 0 });
    put("figureName", { opacity: 0 });
  };

  const later = (name: string, ms: number, run: () => void) => {
    const s = scene.current;
    if (!s) return;
    clearTimeout(s.timers[name]);
    s.timers[name] = setTimeout(run, ms);
  };

  const showFigure = (stars: number[], name: string) => {
    const s = scene.current;
    if (!s) return;
    const at = performance.now();
    s.figure = { stars, name, at };
    delete s.sent.figure;
    const draw = () => {
      if (scene.current?.figure?.at !== at) return;
      const p = clamp((performance.now() - at) / FIGURE_MS);
      drawFigure(p);
      if (p < 1) requestAnimationFrame(draw);
    };
    draw();
    later("figure", 9000, () => {
      if (scene.current) scene.current.figure = null;
      hideFigure();
    });
  };

  /** Runs a short one-off animation by hand: `draw` gets its progress each frame. */
  const play = (name: string, ms: number, draw: (progress: number) => void) => {
    const s = scene.current;
    if (!s) return;
    const began = performance.now();
    s.plays[name] = began;
    const step = () => {
      if (scene.current?.plays[name] !== began) return;
      const progress = clamp((performance.now() - began) / ms);
      draw(progress);
      if (progress < 1) requestAnimationFrame(step);
    };
    step();
  };

  const meteor = (x: number, y: number) => {
    const s = scene.current;
    if (!s) return;
    const angle = 0.42 + ((x * 7 + y * 3) % 10) * 0.035;
    const ux = (x > s.geo.w * 0.5 ? -1 : 1) * Math.cos(angle);
    const uy = Math.sin(angle);
    const run = 260 + ((x + y) % 5) * 30;
    play("meteor", 780, (p) => {
      const glow = p < 0.14 ? p / 0.14 : 1 - smooth(0.45, 1, p);
      if (p >= 1 || glow <= 0) return put("meteor", { paths: [] });
      const hx = x + ux * run * p;
      const hy = y + uy * run * p;
      const tail = Math.min(150, run * p);
      const cut = (from: number, to: number) => `M${(hx - ux * tail * from).toFixed(1)} ${(hy - uy * tail * from).toFixed(1)}L${(hx - ux * tail * to).toFixed(1)} ${(hy - uy * tail * to).toFixed(1)}`;
      put("meteor", {
        paths: [
          { d: cut(1, 0.55), stroke: "#cfdcff", strokeWidth: 0.8, cap: "round", opacity: 0.18 * glow },
          { d: cut(0.55, 0.22), stroke: "#dfe8ff", strokeWidth: 1.1, cap: "round", opacity: 0.42 * glow },
          { d: cut(0.22, 0), stroke: "#ffffff", strokeWidth: 1.6, cap: "round", opacity: 0.95 * glow },
        ],
      });
    });
  };

  const pulse = (x: number, y: number, lines: [string, string]) => {
    const s = scene.current;
    if (!s) return;
    const ink = s.sky.dark ? "#f3f6ff" : "#0c2146";
    play("ring", 1500, (p) => {
      const r = 24 + 46 * (1 - (1 - p) ** 3);
      put("ring", { paths: p >= 1 ? [] : [{ d: `M${(x - r).toFixed(1)} ${y.toFixed(1)}a${r.toFixed(1)} ${r.toFixed(1)} 0 1 0 ${(r * 2).toFixed(1)} 0a${r.toFixed(1)} ${r.toFixed(1)} 0 1 0 ${(-r * 2).toFixed(1)} 0`, stroke: ink, strokeWidth: 1.2, opacity: 0.7 * (1 - p) ** 1.5 }] });
    });
    put("tag", { x: clamp(x - 130, 8, s.geo.w - 268), y: y > s.geo.horizon - 150 ? y - 104 : y + 50 });
    put("tagLines", { opacity: 1 });
    put("tagTitle", { color: ink, spans: [{ t: lines[0] }] });
    put("tagNote", { color: ink, spans: [{ t: lines[1] }] });
    later("tag", 5200, () => put("tagLines", { opacity: 0 }));
  };

  /** A press on the open sky: a figure among the stars, a cloud, or a falling star. */
  const pressSky = (x: number, y: number) => {
    const s = scene.current;
    if (!s || y > s.geo.horizon) return;
    const figure = s.sky.depth > FIGURE_DEPTH ? figureNear(s.stars.seen, x, y) : null;
    if (figure) return showFigure(figure.stars, figure.name);
    const g = s.geo;
    const sky0 = Math.max(g.w, 760);
    const hit = CLOUDS.findIndex((c, i) => {
      const w = c.w * sky0;
      const span = g.w + w;
      const left = ((((c.u * span + s.drift[i]! + s.nudge[i]!) % span) + span) % span) - w;
      return Math.abs(x - (left + w / 2)) < w * 0.36 && Math.abs(y - c.v * g.horizon) < c.h * g.horizon * 0.42;
    });
    if (hit >= 0) {
      const el = els[`cloud${hit}`];
      s.nudge[hit]! += 46;
      el?.set({ motion: { dur: 2.6, bounce: 0 }, scale: 1.05 });
      paint();
      later(`cloud${hit}`, 2600, () => el?.set({ scale: 1 }));
      later(`cloudRest${hit}`, 5400, () => el?.set({ motion: undefined }));
      return;
    }
    if (s.sky.depth > 1) meteor(x, y);
  };

  const drag = (body: "sun" | "moon") => (d: Drag) => {
    const s = scene.current;
    if (!s) return;
    const g = s.geo;
    const lat = place().lat;
    if (d.phase === "start") {
      wakeScene();
      cancelAnimationFrame(s.home);
      const which = body === "sun" ? s.sky.sun : s.sky.moon;
      const [x, y] = bodyAt(g, which);
      s.grab = { body, x, y, dec: which.dec, hour: which.hour, turned: 0, from: scrubbed(), moved: false };
      return;
    }
    const grab = s.grab;
    if (!grab) return;
    if (Math.hypot(d.dx, d.dy) > 3) grab.moved = true;
    if (grab.moved) {
      const side = lat >= 0 ? 1 : -1;
      const px = (grab.x + d.dx - g.cx) / g.rx;
      const py = (g.horizon - (grab.y + d.dy)) / g.ry;
      const hour = Math.atan2((side * px) / Math.cos(grab.dec), (py - Math.sin(lat) * Math.sin(grab.dec)) / (Math.cos(lat) * Math.cos(grab.dec)));
      grab.turned += fold(hour - grab.hour);
      grab.hour = hour;
      setScrub(clamp(grab.from + (grab.turned / TAU) * DAY * (body === "moon" ? 1.035 : 1), -DAY, DAY));
      paint();
    }
    if (d.phase !== "end") return;
    s.grab = null;
    if (!grab.moved) {
      const w = said.current.words;
      const [x, y] = bodyAt(g, body === "sun" ? s.sky.sun : s.sky.moon);
      if (body === "sun") {
        const day = sunDay(now(), place());
        const next = day.set !== null && day.rise !== null ? (now() < day.rise ? `${w.sunrise} ${said.current.clock.format(day.rise)}` : now() < day.set ? `${w.sunset} ${said.current.clock.format(day.set)}` : `${w.sunrise} ${said.current.clock.format(sunDay(now() + DAY, place()).rise ?? day.rise)}`) : "";
        pulse(x, Math.min(y, g.horizon - 10), [next, w.drag]);
      } else pulse(x, y, [moonName(w, s.sky.moon.age), `${Math.round(s.sky.moon.lit * 100)}%`]);
      return;
    }
    const from = scrubbed();
    const began = performance.now();
    const length = 900 + Math.min(900, Math.abs(from) / 20_000);
    const back = () => {
      const p = clamp((performance.now() - began) / length);
      setScrub(p >= 1 ? 0 : from * (1 - p) ** 3);
      paint();
      if (p < 1 && scene.current) scene.current.home = requestAnimationFrame(back);
    };
    back();
  };

  useLayoutEffect(() => {
    setWantsDark(colorMode === "dark");
  });

  useLayoutEffect(() => {
    if (!size) return;
    fitPlan(size.w);
    const geo = geoOf(size.w, size.h);
    if (scene.current) scene.current.geo = geo;
    else scene.current = { geo, sky: skyNow(), stars: { paths: [], bright: [], seen: [] }, view: { w: geo.w, horizon: geo.horizon, lat: 0, lst: 0 }, drift: CLOUDS.map(() => 0), nudge: CLOUDS.map(() => 0), sent: {}, grab: null, home: 0, home2: 0, dusk: null, figure: null, timers: {}, plays: {}, lastTint: 0 };
    paint();
  }, [size]);

  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setTimeout>;
    const turn = () => {
      paint();
      timer = setTimeout(turn, focused && Math.abs(skyNow().alt) < TWILIGHT ? 20_000 : 60_000);
    };
    turn();
    const off = onClockJump(() => {
      put("tagLines", { opacity: 0 });
      paint();
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [visible, focused]);

  const reduced = useReducedMotion();
  useLayoutEffect(() => holdStill(reduced), [reduced]);

  useEffect(
    () => () => {
      const s = scene.current;
      if (!s) return;
      cancelAnimationFrame(s.home);
      cancelAnimationFrame(s.home2);
      for (const timer of Object.values(s.timers)) clearTimeout(timer);
      s.plays = {};
      setScrub(0);
    },
    [],
  );

  const beat = useRef(0);
  useSceneTick(
    (_, dt) => {
      const s = scene.current;
      if (!s || s.grab || scrubbed() !== 0) return;
      const g = s.geo;
      const sky0 = Math.max(g.w, 760);
      const n = s.stars.bright.length;
      if (resting) {
        if (n === 0) return;
        const turn = beat.current++;
        const one = (turn >> 1) % n;
        const star = s.stars.bright[one]!;
        if (star.glow < 0.02) return;
        els[`spark${one}`]?.set({ opacity: turn % 2 ? star.glow : star.glow * (0.4 + 0.35 * Math.random()) });
        delete s.sent[`spark${one}`];
        return;
      }
      CLOUDS.forEach((c, i) => {
        s.drift[i]! += c.speed * dt;
        const w = c.w * sky0;
        const span = g.w + w;
        put(`cloud${i}`, { x: ((((c.u * span + s.drift[i]! + s.nudge[i]!) % span) + span) % span) - w, y: c.v * g.horizon - (c.h * g.horizon) / 2, w, h: c.h * g.horizon + 10, opacity: s.sky.cloud.alpha * c.density });
      });
      if (n > 0) {
        const one = beat.current++ % n;
        const star = s.stars.bright[one]!;
        els[`spark${one}`]?.set({ opacity: star.glow * (0.5 + 0.5 * Math.random()) });
        const other = s.stars.bright[(one + 3) % n]!;
        els[`spark${(one + 3) % n}`]?.set({ opacity: other.glow });
        delete s.sent[`spark${one}`];
      }
      if (s.sky.depth > 4 && Math.random() < dt / 75) meteor(g.w * (0.15 + 0.7 * Math.random()), g.horizon * (0.08 + 0.4 * Math.random()));
    },
    { fps: 4, idleFps: resting ? 2 : 0 },
  );

  const onSky = (d: Drag) => {
    if (d.phase === "start") wakeScene();
    if (d.phase === "end" && Math.hypot(d.dx, d.dy) < 4) pressSky(d.x, d.y);
  };

  return (
    <box absolute={FULL} fill="#0a1024" onSize={setSize} onDrag={onSky}>
      <box ref={bind("air")} absolute={FULL} inert />
      <box ref={bind("belt")} absolute={FULL} inert opacity={0} />
      <box ref={bind("glow")} absolute={FULL} inert opacity={0} />
      <vector ref={bind("galaxy")} absolute={ORIGIN} w={Math.ceil((size?.w ?? 1400) / 4)} h={Math.ceil(geoOf(size?.w ?? 1400, size?.h ?? 940).horizon / 4)} scale={4} origin={[0, 0]} inert opacity={0} svg={BLANK} />
      <vector ref={bind("stars")} absolute={ORIGIN} w={size?.w ?? 1400} h={geoOf(size?.w ?? 1400, size?.h ?? 940).horizon} viewBox={[size?.w ?? 1400, geoOf(size?.w ?? 1400, size?.h ?? 940).horizon]} cache inert paths={[]} />
      {Array.from({ length: SPARKS }, (_, i) => (
        <box key={i} ref={bind(`spark${i}`)} absolute={ORIGIN} inert opacity={0} />
      ))}
      <box ref={bind("moonHalo")} absolute={ORIGIN} w={340} h={340} inert opacity={0} />
      <vector ref={bind("moon")} absolute={ORIGIN} w={48} h={48} inert opacity={0} svg={BLANK} />
      <box ref={bind("glare")} absolute={FULL} inert opacity={0} />
      <box ref={bind("sun")} absolute={ORIGIN} inert opacity={0} />
      {CLOUDS.map((c, i) => (
        <box key={i} ref={bind(`cloud${i}`)} absolute={ORIGIN} inert opacity={0}>
          <image ref={bind(`shade${i}`)} absolute={{ left: 0, top: 5 }} src={c.src} fit="stretch" />
          <image ref={bind(`lit${i}`)} absolute={ORIGIN} src={c.src} fit="stretch" />
        </box>
      ))}
      {RIDGE_PATHS.map((_, i) => [<vector key={`r${i}`} ref={bind(`ridge${i}`)} viewBox={[LAND.w, LAND.h]} cache inert paths={[]} />, <box key={`m${i}`} ref={bind(`mist${i}`)} inert />])}
      <vector ref={bind("ground")} h={GROUND.h} viewBox={[LAND.w, GROUND.h]} cache inert paths={[]} />
      <box ref={bind("depth")} inert />
      <vector ref={bind("arc")} absolute={ORIGIN} w={size?.w ?? 1400} h={size?.h ?? 940} viewBox={[size?.w ?? 1400, size?.h ?? 940]} inert opacity={0} motion={{ dur: 0.5, bounce: 0 }} paths={[]} />
      <vector ref={bind("figure")} absolute={ORIGIN} w={size?.w ?? 1400} h={size?.h ?? 940} viewBox={[size?.w ?? 1400, size?.h ?? 940]} inert opacity={0} motion={{ dur: 1.2, bounce: 0 }} paths={[]} />
      <box ref={bind("figureAt")} absolute={ORIGIN} w={220} inert>
        <text ref={bind("figureName")} w={220} textAlign="center" size={11} weight={500} tracking={3.2} color="#dbe4ff" opacity={0} motion={{ dur: 1.2, bounce: 0 }} />
      </box>
      <vector ref={bind("meteor")} absolute={ORIGIN} w={size?.w ?? 1400} h={size?.h ?? 940} viewBox={[size?.w ?? 1400, size?.h ?? 940]} inert paths={[]} />
      <vector ref={bind("ring")} absolute={ORIGIN} w={size?.w ?? 1400} h={size?.h ?? 940} viewBox={[size?.w ?? 1400, size?.h ?? 940]} inert paths={[]} />
      <box ref={bind("tag")} absolute={ORIGIN} w={260} inert>
        <col ref={bind("tagLines")} w={260} gap={3} align="center" opacity={0} motion={{ dur: 0.7, bounce: 0 }}>
          <text ref={bind("tagTitle")} size={15} weight={500} tracking={0.2} textAlign="center" />
          <text ref={bind("tagNote")} size={12} weight={400} opacity={0.72} textAlign="center" />
        </col>
      </box>
      <box ref={bind("when")} absolute={ORIGIN} w={140} inert>
        <text ref={bind("whenText")} w={140} textAlign="center" size={22} weight={300} tracking={0.4} opacity={0} motion={{ dur: 0.5, bounce: 0 }} />
      </box>
      <box id="horizon-moon" ref={bind("moonGrab")} absolute={ORIGIN} w={64} h={64} radius={32} cursor="grab" inert onDrag={drag("moon")} />
      <box id="horizon-sun" ref={bind("sunGrab")} absolute={ORIGIN} w={72} h={72} radius={36} cursor="grab" inert onDrag={drag("sun")} />
    </box>
  );
}
