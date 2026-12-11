"use client";

import { useRef } from "react";
import { DownloadButton, FreeNote, HeroAlso } from "@/components/download-button";
import { HeroApp, type HeroAppUi } from "@/components/hero-app/hero-app";
import { useMessages } from "@/i18n/client";
import { rich } from "@/i18n/format";
import { StellaCharacter, useWanderingGaze, type StellaMarkHandle } from "./stella-character";
import o from "./opening.module.css";

function Coast() {
  return (
    <div className={o.coast} aria-hidden="true">
      <picture>
        <source media="(max-width: 900px)" srcSet="/landing/riviera-small.webp" />
        <img src="/landing/riviera.webp" width="2400" height="1504" alt="" fetchPriority="high" />
      </picture>
      <svg className={o.swifts} viewBox="0 0 240 94" fill="currentColor">
        <path d="M0 35q19-5 29 8 6-17 26-22Q35 33 31 49l-4-1Q21 37 0 35Z" />
        <path d="M95 12q10-1 15 5 4-8 13-10-9 4-12 13l-2 1q-4-6-14-9Z" />
        <path d="M66 72q14-6 24 1 6-13 17-15-11 6-16 19h-2q-8-7-23-5Z" />
      </svg>
    </div>
  );
}

function Mascot() {
  const ref = useRef<HTMLDivElement>(null);
  const mark = useRef<StellaMarkHandle | null>(null);
  useWanderingGaze(mark, ref);
  return (
    <div ref={ref} className={o.mascot} aria-hidden="true">
      <StellaCharacter size={null} eyeColor="#fff" handleRef={mark} className={o.mark} />
    </div>
  );
}

export function Opening({ appUi, locale }: { appUi: HeroAppUi; locale: string }) {
  const m = useMessages("landing").opening;
  return (
    <section className={o.hero} data-tone="light" data-bg="#fff" aria-labelledby="hero-title">
      <Coast />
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
      <a
        className={o.stage}
        href="/landing/italian-riviera.pdf"
        target="_blank"
        rel="noopener"
        lang="en"
        aria-label="Open the sample guide: Italian Riviera by train (PDF)"
      >
        <div className={o.window}>
          <HeroApp ui={appUi} locale={locale} />
          <Mascot />
        </div>
        <span className={o.guide}>
          {/* eslint-disable-next-line @next/next/no-img-element -- pre-encoded cover of the linked PDF */}
          <img src="/landing/riviera-cover.webp" alt="Italian Riviera by train" width="480" height="676" />
          <svg
            className={o.expand}
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M6 18 18 6M6 6h12v12" />
          </svg>
        </span>
      </a>
    </section>
  );
}
