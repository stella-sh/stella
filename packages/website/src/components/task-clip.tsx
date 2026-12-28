"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { preload } from "react-dom";
import { siteEvent } from "@/components/download-button";
import { fmt } from "@/i18n/format";
import { TASK_CLIP_LABELS, clipPath, type TaskClip, type TaskClipLabels } from "@/lib/task-clips";
import c from "./task-clip.module.css";

const noop = () => () => {};

const narrowQuery = "(max-width: 640px)";
const watchNarrow = (cb: () => void) => {
  const mq = window.matchMedia(narrowQuery);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};
const isNarrow = () => window.matchMedia(narrowQuery).matches;

const quiet = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
  Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData);

export function TaskClips({
  clips,
  className,
  labels = TASK_CLIP_LABELS,
}: {
  clips: TaskClip[];
  className?: string;
  labels?: TaskClipLabels;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [index, setIndex] = useState(0);
  const [visible, setVisible] = useState(false);
  const quietMode = useSyncExternalStore(noop, quiet, () => false);
  const narrow = useSyncExternalStore(watchNarrow, isNarrow, () => false);
  const [blocked, setBlocked] = useState(false);
  const [started, setStarted] = useState(false);
  const waiting = (quietMode || blocked) && !started;
  const clip = clips[index] ?? clips[0];

  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)), { threshold: 0.35 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    if (visible && !waiting) {
      v.play().catch(() => setBlocked(true));
    } else {
      v.pause();
    }
  }, [visible, waiting, index]);

  if (!clip) return null;
  const first = clips[0];
  if (first && !(first.poster && first.phone)) {
    preload(clipPath(first, first.poster ?? "poster.jpg"), { as: "image", fetchPriority: "high" });
  }
  const style = {
    "--clip-ar": `${clip.w} / ${clip.h}`,
    "--clip-ar-phone": clip.phone ? "1 / 1" : `${clip.w} / ${clip.h}`,
  } as CSSProperties;

  return (
    <figure className={[c.clip, className].filter(Boolean).join(" ")}>
      <div ref={frame} className={c.frame} style={style}>
        <video
          key={clip.id}
          ref={video}
          className={c.video}
          poster={clipPath(clip, clip.poster ? (narrow && clip.phone ? clip.poster.replace(/\.jpg$/, "-phone.jpg") : clip.poster) : "poster.jpg")}
          muted
          playsInline
          loop={clips.length === 1}
          preload="none"
          aria-label={fmt(labels.recording, { caption: clip.caption })}
          onEnded={() => setIndex((i) => (i + 1) % clips.length)}
        >
          {clip.phone ? <source src={clipPath(clip, "clip-phone.mp4")} type="video/mp4" media="(max-width: 640px)" /> : null}
          <source src={clipPath(clip, "clip.webm")} type="video/webm" />
          <source src={clipPath(clip, "clip.mp4")} type="video/mp4" />
        </video>
        {waiting ? (
          <button
            type="button"
            className={c.play}
            aria-label={labels.play}
            onClick={() => {
              setStarted(true);
              siteEvent("clip-play");
              video.current?.play().catch(() => {});
            }}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
              <path d="M7 4.6v14.8c0 .8.9 1.3 1.6.8l11.5-7.4c.6-.4.6-1.3 0-1.7L8.6 3.8C7.9 3.3 7 3.8 7 4.6z" />
            </svg>
          </button>
        ) : null}
      </div>
      <figcaption className={c.caption}>
        <span>{clip.caption}</span>
        {clips.length > 1 ? (
          <span className={c.dots}>
            {clips.map((other, i) => (
              <button
                key={other.id}
                type="button"
                className={c.dot}
                aria-label={other.caption}
                aria-current={i === index ? "true" : undefined}
                onClick={() => setIndex(i)}
              />
            ))}
          </span>
        ) : null}
      </figcaption>
    </figure>
  );
}
