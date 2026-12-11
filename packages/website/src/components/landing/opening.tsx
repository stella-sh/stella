"use client";

import { useEffect, useRef } from "react";
import { DownloadButton, FreeNote, HeroAlso } from "@/components/download-button";
import { useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import o from "./opening.module.css";

const TILT = -9;
const TURN = 2 * Math.PI;
const START = -0.057;
const LOGOS = ["claude-mark", "chatgpt", "gemini-color"];

function position(phase: number, index: number) {
  const angle = (phase + index / 3) * TURN;
  const tilt = (TILT * Math.PI) / 180;
  const depth = Math.sin(angle);
  const x = 304 * Math.cos(angle);
  const y = 172 * depth;
  const u = x * Math.cos(tilt) - y * Math.sin(tilt);
  const v = x * Math.sin(tilt) + y * Math.cos(tilt);
  return `translate(${Math.round(u * 125) / 1000}%, ${Math.round((v * 10000) / 46) / 1000}%) scale(${Math.round(10000 + depth * 1200) / 10000})`;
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
    <svg className={o.lights} viewBox="0 0 800 460" fill="white">
      {GLINTS.map(([x, y, size], i) => (
        <g key={x} transform={`translate(${x} ${y}) scale(${size / 32})`}>
          <path
            d="M0 -19C2 -4 3 -2 14 0C3 2 2 4 0 19C-2 4 -3 2 -14 0C-3 -2 -2 -4 0 -19Z"
            style={{ animationDelay: `${-(i * 137) / 100}s` }}
          />
        </g>
      ))}
    </svg>
  );
}

function Orbit() {
  const orbit = useRef<HTMLDivElement>(null);
  const satellites = useRef<HTMLDivElement>(null);
  const face = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = orbit.current;
    const holder = satellites.current;
    const eyes = face.current;
    if (!el || !holder || !eyes) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const frames = 120;
    const animations = Array.from(holder.children, (item, i) => {
      const poses = Array.from({ length: frames + 1 }, (_, k) => ({ transform: position(START + k / frames, i) }));
      return item.animate(poses, { duration: 20000, iterations: Infinity });
    });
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
      for (const anim of animations) {
        if (playing) anim.play();
        else anim.pause();
      }
      if (playing) window.addEventListener("pointermove", move, { passive: true });
      else window.removeEventListener("pointermove", move);
    };
    sync();
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      sync();
    });
    observer.observe(el);
    reduce.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      observer.disconnect();
      for (const anim of animations) anim.cancel();
      clearTimeout(timer);
      window.removeEventListener("pointermove", move);
      reduce.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return (
    <div className={o.orbit} aria-hidden="true" ref={orbit}>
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
          <span />
          <span />
        </div>
      </div>
      <div className={o.satellites} ref={satellites}>
        {LOGOS.map((logo, index) => (
          <div key={logo} style={{ transform: position(START, index) }}>
            <span className={o.planet}>
              {/* eslint-disable-next-line @next/next/no-img-element -- the marks are vector assets */}
              <img src={`/landing/logos/${logo}.svg`} width="60" height="60" alt="" />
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
