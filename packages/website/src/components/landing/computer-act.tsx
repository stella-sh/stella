"use client";

import { useEffect, useRef } from "react";
import { useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import { createSpring, ease, lerp, seg, useInViewOnce, useTimeline, type Spring } from "./motion";
import { StellaCharacter } from "./stella-character";
import c from "./computer-act.module.css";

const W = 1200;
const H = 750;
const U0 = 0.3;
const U1 = 3.25;
const PLAY = 11 / 1.5;
const CYCLE = PLAY + 2.6;

type Key = { u: number; x: number; y: number };

const PATH: Key[] = [
  { u: 0.35, x: 1320, y: 470 },
  { u: 0.85, x: 430, y: 117 },
  { u: 1.3, x: 450, y: 125 },
  { u: 1.6, x: 706, y: 304 },
  { u: 1.75, x: 706, y: 304 },
  { u: 2.0, x: 392, y: 392 },
  { u: 2.12, x: 392, y: 392 },
  { u: 2.3, x: 460, y: 574 },
  { u: 2.42, x: 460, y: 574 },
  { u: 2.72, x: 1015, y: 446 },
  { u: 2.85, x: 1015, y: 446 },
  { u: 3.2, x: 1110, y: 640 },
];

const CLICKS = [0.9, 1.65, 2.06, 2.36, 2.8];

function pathAt(u: number) {
  if (u <= PATH[0].u) return PATH[0];
  for (let i = 1; i < PATH.length; i += 1) {
    const a = PATH[i - 1];
    const b = PATH[i];
    if (u <= b.u) {
      const t = ease.inOut((u - a.u) / (b.u - a.u));
      return { u, x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
    }
  }
  return PATH[PATH.length - 1];
}

function stageAt(u: number) {
  if (u < 1.3) return "search";
  if (u < 1.68) return "results";
  if (u < 2.08) return "times";
  if (u < 2.38) return "confirm";
  if (u < 2.8) return "drag";
  return "done";
}

export function ComputerAct() {
  const m = useMessages("landing").computer;
  const QUERY = m.query;
  const sectionRef = useRef<HTMLElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const rippleRef = useRef<HTMLSpanElement>(null);
  const queryRef = useRef<HTMLSpanElement>(null);
  const chipRef = useRef<HTMLDivElement>(null);
  const fit = useRef({ scale: 1, zoom: 1, vw: 0, vh: 0 });
  const springs = useRef<{ x: Spring; y: Spring } | null>(null);
  const live = useRef({ x: 1320, y: 470, stage: "", query: "", dragging: false, enter: 0 });

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const apply = () => {
      const f = fit.current;
      const l = live.current;
      const z = f.zoom;
      const s = f.scale * z;
      const camX = Math.min(Math.max(l.x, (f.vw / s) / 2), W - (f.vw / s) / 2);
      const camY = Math.min(Math.max(l.y, (f.vh / s) / 2), H - (f.vh / s) / 2);
      const cx = z > 1.01 ? camX : W / 2;
      const cy = z > 1.01 ? camY : H / 2;
      const rise = (1 - l.enter) * 80;
      if (canvasRef.current) {
        canvasRef.current.style.transform = `translate3d(${f.vw / 2 - cx * s}px, ${f.vh / 2 - cy * s + rise}px, 0) scale(${s})`;
      }
      if (cursorRef.current) {
        cursorRef.current.style.transform = `translate3d(${l.x}px, ${l.y}px, 0) scale(${Math.min(2.4, 1 / s)})`;
      }
      if (chipRef.current && l.dragging) {
        chipRef.current.style.transform = `translate3d(${l.x - 460}px, ${l.y - 574}px, 0) rotate(-4deg) scale(1.04)`;
      }
    };
    const measure = () => {
      const rect = view.getBoundingClientRect();
      const f = fit.current;
      f.vw = rect.width;
      f.vh = rect.height;
      f.scale = Math.min(rect.width / W, rect.height / H);
      f.zoom = rect.width < 700 ? Math.min(2.6, rect.height / H / f.scale) : 1;
      apply();
    };
    const x = createSpring(1320, (v) => {
      live.current.x = v;
      apply();
    }, { stiffness: 260, damping: 26 });
    const y = createSpring(470, (v) => {
      live.current.y = v;
      apply();
    }, { stiffness: 260, damping: 26 });
    springs.current = { x, y };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(view);
    return () => {
      ro.disconnect();
      x.dispose();
      y.dispose();
    };
  }, []);

  useTimeline(sectionRef, (seconds) => {
    const cycle = seconds % CYCLE;
    const u = U0 + Math.min(PLAY, cycle) * ((U1 - U0) / PLAY);
    const l = live.current;
    const p = pathAt(u);
    springs.current?.x.set(p.x);
    springs.current?.y.set(p.y);

    l.enter = ease.out(seg(seconds, 0, 0.6));

    const stage = stageAt(u);
    if (stage !== l.stage && canvasRef.current) {
      l.stage = stage;
      canvasRef.current.dataset.stage = stage;
    }
    const n = Math.round(QUERY.length * seg(u, 0.95, 1.25));
    const q = QUERY.slice(0, n);
    if (q !== l.query && queryRef.current) {
      l.query = q;
      queryRef.current.textContent = q;
    }
    const dragging = u >= 2.36 && u < 2.8;
    if (dragging !== l.dragging && chipRef.current) {
      l.dragging = dragging;
      if (!dragging) chipRef.current.style.transform = "";
    }

    let ripple = 0;
    for (const click of CLICKS) {
      const d = u - click;
      if (d >= 0 && d < 0.18) ripple = d / 0.18;
    }
    if (rippleRef.current) {
      rippleRef.current.style.opacity = ripple > 0 ? String(1 - ripple) : "0";
      rippleRef.current.style.transform = `translate(-50%, -50%) scale(${0.3 + ripple * 1.4})`;
    }
    cursorRef.current?.setAttribute("data-press", ripple > 0 && ripple < 0.4 ? "1" : "0");
  }, { reducedAt: PLAY, threshold: 0.4 });

  useInViewOnce(sectionRef);

  return (
    <section
      ref={sectionRef}
      className={c.act}
      data-tone="light"
      data-bg="#ffffff"
      aria-labelledby="computer-title"
    >
      <div className={c.sticky}>
        <h2 id="computer-title" className={c.title}>
          {rich(m.title, { span: (ch, k) => <span key={k}>{ch}</span> })}
        </h2>
        <div ref={viewRef} className={c.view} aria-hidden="true">
          <div ref={canvasRef} className={c.canvas} data-stage="search">
            <div className={c.menubar}>
              <b>&#10035;</b>
              <span>{m.menu.browser}</span>
              <span>{m.menu.file}</span>
              <span>{m.menu.edit}</span>
              <span>{m.menu.view}</span>
              <em>{m.menu.clock}</em>
            </div>

            <div className={c.browser}>
              <div className={c.tabs}>
                <span className={c.lights}>
                  <i />
                  <i />
                  <i />
                </span>
                <span className={c.tab}>{m.tab}</span>
                <span className={c.tabGhost}>{m.inbox}</span>
              </div>
              <div className={c.urlbar}>
                <span className={c.navBtns}>&#8592; &#8594;</span>
                <span className={c.url}>
                  <span ref={queryRef} />
                  <i className={c.urlCaret} />
                </span>
              </div>
              <div className={c.page}>
                <div className={c.siteHead}>
                  <b>pitstop</b>
                  <span>{m.filters.service}</span>
                  <span>{m.filters.when}</span>
                  <span>{m.filters.near}</span>
                </div>
                <div className={c.empty}>
                  <span className={c.globe} />
                </div>
                <div className={c.results}>
                  <div className={c.row} data-best="1">
                    <span className={c.air} style={{ background: "#e23c3c" }} />
                    <span className={c.times}>
                      <b>Northside Auto</b>
                      <small>{m.results[0]!.meta}</small>
                    </span>
                    <span className={c.price}>$59</span>
                    <span className={c.select}>{m.select}</span>
                  </div>
                  <div className={c.row}>
                    <span className={c.air} style={{ background: "#f0a020" }} />
                    <span className={c.times}>
                      <b>Mission Tire &amp; Lube</b>
                      <small>{m.results[1]!.meta}</small>
                    </span>
                    <span className={c.price}>$64</span>
                    <span className={c.select}>{m.select}</span>
                  </div>
                  <div className={c.row}>
                    <span className={c.air} style={{ background: "#1d4fd8" }} />
                    <span className={c.times}>
                      <b>Bayview Quick Lube</b>
                      <small>{m.results[2]!.meta}</small>
                    </span>
                    <span className={c.price}>$79</span>
                    <span className={c.select}>{m.select}</span>
                  </div>
                </div>
                <div className={c.slots}>
                  <p>{m.pickTime}</p>
                  <div className={c.slotDays}>
                    {m.slotDays.map((day, i) => (
                      <span key={i}>{day}</span>
                    ))}
                  </div>
                  <div className={c.slotHours}>
                    {m.slotHours.map((hour, i) => (
                      <span key={i}>{hour}</span>
                    ))}
                  </div>
                  <div className={c.slotGrid}>
                    {Array.from({ length: 36 }, (_, i) => {
                      const row = Math.floor(i / 6);
                      const col = i % 6;
                      const taken = [1, 4, 6, 8, 9, 15, 20, 22, 27, 31, 34].includes(i);
                      return (
                        <span
                          key={i}
                          className={c.slot}
                          data-taken={taken ? "1" : "0"}
                          data-pick={row === 2 && col === 0 ? "1" : "0"}
                        />
                      );
                    })}
                  </div>
                  <span className={c.confirm}>{m.confirm}</span>
                </div>
                <div className={c.booked}>
                  <span className={c.tick} />
                  <b>{m.booked}</b>
                  <small>{m.bookedMeta}</small>
                </div>
              </div>
            </div>

            <div ref={chipRef} className={c.chip}>
              <b>{m.chipTitle}</b>
              <span>{m.chipMeta}</span>
            </div>

            <div className={c.calendar}>
              <div className={c.calHead}>
                <span className={c.lights}>
                  <i />
                  <i />
                  <i />
                </span>
                <b>{m.month}</b>
              </div>
              <div className={c.week}>
                {m.week.map((d, i) => (
                  <span key={i} className={c.day}>
                    {d}
                  </span>
                ))}
                <span className={c.ev} style={{ gridColumn: 1, gridRow: "3 / span 2" }}>
                  {m.events.standup}
                </span>
                <span className={c.ev} style={{ gridColumn: 2, gridRow: "6 / span 3" }} data-c="g">
                  {m.events.gym}
                </span>
                <span className={c.ev} style={{ gridColumn: 3, gridRow: "2 / span 2" }} data-c="o">
                  {m.events.dentist}
                </span>
                <span className={c.ev} style={{ gridColumn: 5, gridRow: "4 / span 2" }}>
                  {m.events.lunch}
                </span>
                <span className={c.newEv}>
                  <b>{m.events.oilChange}</b>
                  <small>11:00</small>
                </span>
              </div>
            </div>

            <div className={c.toast}>
              <StellaCharacter size={30} className={c.toastMark} eyeColor="#ffffff" />
              <span>
                <b>Stella</b>
                {m.toast}
              </span>
            </div>

            <div ref={cursorRef} className={c.cursor}>
              <span ref={rippleRef} className={c.ripple} />
              <svg viewBox="0 0 28 32" width="28" height="32">
                <defs>
                  <linearGradient id="stella-cursor" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stopColor="#00e5ff" />
                    <stop offset="0.45" stopColor="#5243ff" />
                    <stop offset="1" stopColor="#ff4ac0" />
                  </linearGradient>
                </defs>
                <path
                  d="M3 2 L3 25 L9.5 19.5 L14 29 L18.5 27 L14 17.8 L22.5 17.5 Z"
                  fill="url(#stella-cursor)"
                  stroke="#fff"
                  strokeWidth="2"
                  strokeLinejoin="round"
                />
              </svg>
              <span className={c.cursorTag}>Stella</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
