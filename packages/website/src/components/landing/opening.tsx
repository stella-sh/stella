"use client";

import { type CSSProperties, useEffect, useRef } from "react";
import { DownloadButton, FreeNote, HeroAlso } from "@/components/download-button";
import { useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import o from "./opening.module.css";

const TILT = -9;
const MODELS = [
  { logo: "claude-mark", light: "#ffad72" },
  { logo: "chatgpt", light: "#62fff2" },
  { logo: "gemini-color", light: "#e2a2ff" },
];

// A thin, tapered reflection in the same plane as the orbit. It lengthens
// naturally as each mark comes forward and foreshortens around the bends.
function Wake({ logo, light }: (typeof MODELS)[number]) {
  const id = `wake-${logo}`;
  return (
    <svg className={o.wake} viewBox="-240 -324 240 144" fill="none">
      <defs>
        <linearGradient id={id} x1="0" x2="1" y1="0" y2="0">
          <stop stopColor={light} stopOpacity="0" />
          <stop offset=".7" stopColor={light} />
          <stop offset="1" stopColor="white" />
        </linearGradient>
      </defs>
      <path d="M-222 -202A300 300 0 0 1 0 -300" stroke={`url(#${id})`} opacity=".9" strokeWidth="21" />
      <path d="M-222 -202A300 300 0 0 1 0 -300" stroke={`url(#${id})`} strokeWidth="8" />
      <path d="M-190 -232Q-110 -299 0 -304V-296Q-100 -297 -190 -232Z" fill="white" />
    </svg>
  );
}

const GLINTS = [
  [52, 145, 31],
  [89, 103, 9],
  [197, 67, 15],
  [212, 249, 14],
  [244, 283, 28],
  [262, 198, 7],
  [352, 34, 10],
  [508, 16, 18],
  [559, 229, 22],
  [611, 183, 9],
  [680, 357, 14],
  [726, 313, 36],
  [758, 109, 19],
  [156, 418, 20],
  [600, 402, 8],
];

function Starlight() {
  return (
    <div className={o.lights}>
      {GLINTS.map(([x, y, size], i) => (
        <svg
          key={x}
          viewBox="-16 -19 32 38"
          fill="white"
          style={{
            left: `${x / 8}%`,
            top: `${(y / 460) * 100}%`,
            width: `${size / 8}%`,
            animationDelay: `${-(i * 137) / 100}s`,
          }}
        >
          <path d="M0 -19C2 -4 3 -2 14 0C3 2 2 4 0 19C-2 4 -3 2 -14 0C-3 -2 -2 -4 0 -19Z" />
        </svg>
      ))}
    </div>
  );
}

function Orbit() {
  const orbit = useRef<HTMLDivElement>(null);
  const face = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = orbit.current;
    const eyes = face.current;
    if (!el || !eyes) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer = 0;
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left - rect.width / 2;
      const y = e.clientY - rect.top - rect.height / 2;
      const radius = Math.max(rect.width / 7, Math.hypot(x, y));
      eyes.style.translate = `${(x / radius) * 11}% ${(y / radius) * 16}%`;
      clearTimeout(timer);
      timer = window.setTimeout(() => eyes.style.removeProperty("translate"), 2400);
    };
    let visible = false;
    const sync = () => {
      const playing = visible && !reduce.matches && !document.hidden;
      el.toggleAttribute("data-paused", !playing);
      if (playing) window.addEventListener("pointermove", move, { passive: true });
      else {
        window.removeEventListener("pointermove", move);
        clearTimeout(timer);
        eyes.style.removeProperty("translate");
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      sync();
    });
    observer.observe(el);
    reduce.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      window.removeEventListener("pointermove", move);
      reduce.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return (
    <div className={o.orbit} style={{ "--tilt": `${TILT}deg` } as CSSProperties} aria-hidden="true" ref={orbit}>
      <svg className={o.rings} viewBox="0 0 800 460" fill="none">
        <defs>
          <linearGradient id="trail" x1="0" y1="0" x2="1" y2="1">
            <stop stopColor="#fff" />
            <stop offset=".28" stopColor="#91dfff" />
            <stop offset=".51" stopColor="#fff" />
            <stop offset=".78" stopColor="#e1baff" />
            <stop offset="1" stopColor="#fff4cf" />
          </linearGradient>
        </defs>
        <g transform={`rotate(${TILT} 400 230)`}>
          <ellipse cx="400" cy="230" rx="304" ry="172" stroke="url(#trail)" strokeWidth="8" opacity=".52" />
          <ellipse cx="400" cy="230" rx="304" ry="172" stroke="white" strokeWidth="3.5" />
          <ellipse cx="400" cy="230" rx="324" ry="183" stroke="white" strokeWidth="1.3" opacity=".84" />
          <ellipse cx="400" cy="230" rx="291" ry="160" stroke="white" strokeWidth="1.8" strokeDasharray="1 13" strokeLinecap="round" />
        </g>
      </svg>
      <Starlight />
      <div className={o.star}>
        <div className={o.face} ref={face}>
          <div className={o.eyes}>
            <span />
            <span />
          </div>
        </div>
      </div>
      <div className={o.satellites}>
        {MODELS.map((model, i) => (
          <div className={o.arm} style={{ "--phase": 0.2 + i / MODELS.length } as CSSProperties} key={model.logo}>
            <Wake {...model} />
            <span className={o.planet}>
              {/* eslint-disable-next-line @next/next/no-img-element -- the marks are vector assets */}
              <img src={`/landing/logos/${model.logo}.svg`} width="60" height="60" alt="" />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Opening() {
  const m = useMessages("landing").opening;
  return (
    <section className={o.hero} data-tone="light" data-bg="#fff" aria-labelledby="hero-title">
      <picture className={o.sky}>
        <source media="(max-aspect-ratio: 1 / 1)" srcSet="/landing/daybreak-small.webp" />
        <img src="/landing/daybreak.webp" width="2400" height="1504" alt="" fetchPriority="high" />
      </picture>
      <Orbit />
      <div className={o.copy}>
        <h1 id="hero-title" className={o.title}>
          {rich(m.title, {
            b: (name, key) => (
              <span key={key} className={o.name}>
                {name}
                <svg aria-hidden="true" viewBox="0 0 280 22" preserveAspectRatio="none">
                  <path d="M2 18C61 2 168-3 247 6c9 1 23 3 30 6q6 4-5 3C191 7 95 8 8 21q-9 0-6-3Z" />
                </svg>
              </span>
            ),
          })}
        </h1>
        <p className={o.sub}>{m.sub}</p>
        <div className={o.cta}>
          <DownloadButton />
          <HeroAlso href="/pricing">{m.seePricing}</HeroAlso>
        </div>
        <FreeNote className={o.free} />
      </div>
    </section>
  );
}
