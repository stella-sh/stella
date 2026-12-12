"use client";

import { useMemo, useRef, useState } from "react";
import { Pause, Play, X } from "lucide-react";
import { useLocale, useMessages } from "@/i18n/client";
import type { HeroAppUi } from "../hero-app/app-ui.generated";
import type { AppScript } from "../hero-app/script";
import { StellaApp, type AppControl } from "../hero-app/stella-app";
import s from "./reel.module.css";

function previews(name: string, label: string) {
  return [1, 2, 3].map((i) => ({ src: `/landing/${name}-${i}.webp`, alt: `${label} ${i}` }));
}

export function Reel({ ui }: { ui: HeroAppUi }) {
  const locale = useLocale();
  const close = useMessages("common").afterDownload.close;
  const m = useMessages("landing").reel;
  const control = useRef<AppControl>(null);
  const [paused, setPaused] = useState<boolean | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<{ src: string; alt: string }>();
  const resume = useRef(false);
  const script = useMemo<AppScript>(() => ({
    inProgress: true,
    rows: [
      { kind: "user", text: m.slidesAsk },
      { kind: "user", text: m.gameAsk },
      { kind: "assistant", text: m.slidesReply, previews: previews("lisbon", m.slidesAlt) },
      { kind: "assistant", text: m.gameReply, previews: previews("race", m.gameAlt) },
    ],
    beats: [
      { type: "show", row: 0, running: 1, read: 490 },
      { type: "send", row: 1, typeMs: 960, running: 2 },
      { type: "work", steps: [], duration: 1250 },
      { type: "show", row: 2, running: 1, read: 2100 },
      { type: "show", row: 3, read: 4850 },
    ],
  }), [m]);

  return (
    <section className={s.reel} aria-labelledby="reel-title" data-tone="light" data-bg="#fff">
      <h2 id="reel-title" className={s.title}>{m.title}</h2>
      <div className={s.stage}>
        <StellaApp
          className={s.window}
          theme="light"
          script={script}
          ui={ui}
          locale={locale}
          labels={{ you: "", stella: "Stella" }}
          loop
          controlRef={control}
          onState={(state) => setPaused(state === "paused")}
          onPreview={(src, alt) => {
            resume.current = paused === false;
            control.current?.pause();
            setPreview({ src, alt });
            dialog.current?.showModal();
          }}
        />
        {paused !== null && (
          <button type="button" className={s.control} aria-label={paused ? m.play : m.pause} onClick={() => paused ? control.current?.resume() : control.current?.pause()}>
            {paused ? <Play size={16} fill="currentColor" /> : <Pause size={16} fill="currentColor" />}
          </button>
        )}
      </div>
      <dialog ref={dialog} className={s.viewer} aria-label={preview?.alt} onClick={() => dialog.current?.close()} onClose={() => {
        if (resume.current) control.current?.resume();
      }}>
        {preview && <>
          {/* eslint-disable-next-line @next/next/no-img-element -- same optimized file as the thumbnail */}
          <img src={preview.src} alt={preview.alt} />
          <button type="button" aria-label={close}><X size={20} /></button>
        </>}
      </dialog>
    </section>
  );
}