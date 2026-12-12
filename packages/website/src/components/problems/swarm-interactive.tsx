"use client";

import { useEffect, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { CopyPromptButton } from "@/components/copy-prompt-button";
import { DownloadButton, FreeNote } from "@/components/download-button";
import { SWARM_PROMPTS } from "@/lib/problems/pages/swarm";
import s from "./swarm.module.css";

export function SwarmPrompts({ guide }: { guide: string }) {
  const [selected, select] = useState(0);
  const text = SWARM_PROMPTS[selected]!.text;
  return (
    <div>
      <div className={s.prompt}>
        <div className={s.choices} role="group" aria-label="Choose a prompt">
          {SWARM_PROMPTS.map(({ name }, i) => (
            <button key={name} aria-pressed={i === selected} onClick={() => select(i)}>{name}</button>
          ))}
        </div>
        <p aria-live="polite">{text}</p>
        <div className={s.actions}>
          <CopyPromptButton key={text} text={text} className={s.copy} />
          <a href={`stella://ask?text=${encodeURIComponent(text)}`}>Open in Stella</a>
        </div>
      </div>
      <div className={s.download}>
        <DownloadButton guide={guide} ask={text} desktopOnly />
        <FreeNote guide={guide} desktopOnly />
      </div>
    </div>
  );
}

const duration = 20;
const spacing = 1.25;
const firstLane = -1;
const total = duration / spacing;

/** A stand-alone, locally playable example of the browser prompt, separate from the stream. */
export function CrateRun() {
  const [phase, setPhase] = useState<"ready" | "playing" | "paused" | "over">("ready");
  const [score, setScore] = useState(0);
  const [seconds, setSeconds] = useState(duration);
  const [lane, setLane] = useState(0);
  const field = useRef<HTMLDivElement>(null);
  const crate = useRef<HTMLDivElement>(null);
  const elapsed = useRef(0);
  const player = useRef(0);
  const target = useRef(firstLane);
  const playing = phase === "playing";

  function steer(direction: number) {
    if (!playing) return;
    player.current = Math.min(1, Math.max(-1, player.current + direction));
    setLane(player.current);
  }

  function toggle() {
    if (playing) return setPhase("paused");
    if (phase !== "paused") {
      player.current = 0;
      elapsed.current = 0;
      target.current = firstLane;
      setLane(0);
      setSeconds(duration);
      setScore(0);
    }
    setPhase("playing");
    field.current?.focus({ preventScroll: true });
    const box = field.current?.getBoundingClientRect();
    if (box && (box.top < 80 || box.bottom > innerHeight - 90)) {
      field.current?.scrollIntoView({ block: "center", behavior: "instant" });
    }
  }

  useEffect(() => {
    if (!playing) return;
    const start = performance.now() - elapsed.current * 1000;
    let frame: number;
    function draw(now: number) {
      const time = Math.max(0, Math.min(duration, (now - start) / 1000));
      const index = Math.floor(time / spacing);
      if (index > Math.floor(elapsed.current / spacing)) {
        if (player.current === target.current) setScore((n) => n + 1);
        target.current = Math.floor(Math.random() * 3) - 1;
      }
      elapsed.current = time;
      setSeconds(Math.ceil(duration - time));
      if (time >= duration) return setPhase("over");
      const depth = 0.16 + 0.84 * (time / spacing - index) ** 2;
      if (crate.current) {
        crate.current.style.left = `${50 + 26 * target.current * depth}%`;
        crate.current.style.top = `${49 + 33 * depth}%`;
        crate.current.style.transform = `translate(-50%, -100%) scale(${depth})`;
      }
      frame = requestAnimationFrame(draw);
    }
    const pause = () => { if (document.hidden) setPhase("paused"); };
    frame = requestAnimationFrame(draw);
    document.addEventListener("visibilitychange", pause);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", pause);
    };
  }, [playing]);

  return (
    <figure className={s.game}>
      <div
        className={s.field}
        role="group"
        aria-label="Crate Run. Use the left and right arrow keys or tap either side to change lanes."
        ref={field}
        tabIndex={playing ? 0 : -1}
        onKeyDown={(event) => {
          if (!playing) return;
          if (event.key === "Escape") setPhase("paused");
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          if (!event.repeat) steer(event.key === "ArrowLeft" ? -1 : 1);
        }}
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          steer(event.clientX < box.left + box.width / 2 ? -1 : 1);
        }}
      >
        <div className={s.hud}><span>Crate Run</span><span>{phase !== "ready" && `${score} / ${total} · `}{seconds}s</span></div>
        <div className={s.crate} ref={crate} />
        <div className={s.car} style={{ left: `${50 + lane * 26}%` }} />
        {phase === "over" && <strong className={s.result} role="status">{score} of {total} crates</strong>}
      </div>
      <figcaption>
        <button onClick={toggle}>
          {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
          {{ playing: "Pause", ready: "Play example", over: "Play again", paused: "Resume" }[phase]}
        </button>
        <span>Tap either side or use ← → to collect crates.</span>
      </figcaption>
    </figure>
  );
}
