"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { StellaCharacter, type StellaMarkHandle } from "@/components/landing/stella-character";
import type { HeroAppUi } from "./app-ui.generated";
import type { AppParts, AppPlayer, PlayerState } from "./app-player";
import { AppRowView, Glyph, Markdown, type RowLabels } from "./rows";
import type { AppScript } from "./script";
import t from "./app-theme.generated.module.css";
import s from "./hero-app.module.css";

/** The signed-in account's name on the top bar (ShellTopBarAccount shows the nickname or name). */
const ACCOUNT_NAME = "Sam";

/** "Today 11:40 AM" as the app's ChatTimeDivider writes it (relative day + time of day) in the page's language. */
function todayAt(locale: string, date = new Date()) {
  try {
    const day = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "day");
    const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
    return `${day.charAt(0).toLocaleUpperCase(locale) + day.slice(1)} ${time}`;
  } catch {
    return "";
  }
}

function taskLabel(ui: HeroAppUi, locale: string, count: number) {
  let form = "other";
  try {
    form = new Intl.PluralRules(locale).select(count);
  } catch {}
  return (ui.tasks[form] ?? ui.tasks.other).replace("{count}", String(count));
}

// Before the page's script runs: hide the scripted rows so the window opens on the welcome message alone
// (with reduced motion it stays on the whole chat, at its end). Without JavaScript the whole chat shows.
const ARM_SCRIPT = `(function(){var f=document.currentScript&&document.currentScript.previousElementSibling;if(!f)return;if(matchMedia("(prefers-reduced-motion: reduce)").matches){var s=f.querySelector("[data-scroller]");if(s)s.scrollTop=s.scrollHeight;return}f.setAttribute("data-armed","")})()`;

export type AppControl = { pause(): void; resume(): void; replay(): void };

type Props = {
  onPreview?: (src: string, alt: string) => void;
  script: AppScript;
  ui: HeroAppUi;
  locale: string;
  theme?: "light" | "dark";
  /** Loop (the home hero) or play once and stay on the end (guides). */
  loop?: boolean;
  /** Share of the window that must be on screen for it to play. */
  threshold?: number;
  /** Speaker names for screen readers; without them the window is decorative (aria-hidden). */
  labels?: RowLabels | null;
  captionRef?: RefObject<HTMLElement | null>;
  controlRef?: RefObject<AppControl | null>;
  onState?: (state: PlayerState) => void;
  className?: string;
  style?: CSSProperties;
};

export function StellaApp({ onPreview, script, ui, locale, theme = "light", loop = false, threshold = 0.45, labels = null, captionRef, controlRef, onState, className, style }: Props) {
  const frameRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLSpanElement>(null);
  const mark = useRef<StellaMarkHandle | null>(null);
  const topMark = useRef<StellaMarkHandle | null>(null);
  // The elements the player drives, filled in by callback refs as they mount.
  const [parts] = useState<Partial<AppParts>>(() => ({ rows: [] }));
  const onStateRef = useRef(onState);
  useEffect(() => {
    onStateRef.current = onState;
  }, [onState]);

  useEffect(() => {
    const frame = frameRef.current;
    const app = appRef.current;
    if (!frame || !app) return;
    // Browsers without typed CSS math (tan(atan2(...))) get the scale from here.
    let ro: ResizeObserver | null = null;
    if (!CSS.supports("transform", "scale(tan(atan2(100px, 50px)))")) {
      const fit = () => app.style.setProperty("--s", String(frame.clientWidth / app.offsetWidth));
      ro = new ResizeObserver(fit);
      ro.observe(frame);
      fit();
    }
    const label = todayAt(locale);
    if (dividerRef.current && label) dividerRef.current.textContent = label;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let player: AppPlayer | null = null;
    let io: IntersectionObserver | null = null;
    let inView = false;
    let pageVisible = document.visibilityState === "visible";
    let stopped = false;
    const sync = () => player?.setVisible(inView && pageVisible);
    const onVisibility = () => {
      pageVisible = document.visibilityState === "visible";
      sync();
    };
    const showStill = () => {
      // Reduced motion: the whole conversation, settled at its end.
      const p = parts as AppParts;
      frame.removeAttribute("data-armed");
      for (const row of p.rows) row.hidden = false;
      p.scroller.style.setProperty("--clear", `${p.stack.offsetHeight - 2}px`);
      const toEnd = () => (p.scroller.scrollTop = p.scroller.scrollHeight);
      toEnd();
      void document.fonts?.ready.then(toEnd);
    };
    let playApp: typeof import("./app-player").playApp | null = null;
    const begin = () => {
      if (!playApp) return;
      player?.destroy();
      player = playApp({ ...(parts as AppParts), taskLabel: (count) => taskLabel(ui, locale, count), classes: { statusLayer: s.statusLayer!, shine: s.shine!, paused: s.paused! }, frame, mark, topMark, caption: captionRef?.current ?? null }, script.beats, {
        loop,
        visible: inView && pageVisible,
        onState: (state) => onStateRef.current?.(state),
      });
    };
    if (controlRef) {
      controlRef.current = {
        pause: () => player?.pause(),
        resume: () => player?.resume(),
        replay: begin,
      };
    }
    const start = async () => {
      if (reduce.matches) return showStill();
      // The player loads on its own, after the page is up: none of it is in the page's first script.
      playApp = (await import("./app-player")).playApp;
      if (stopped) return;
      begin();
      io = new IntersectionObserver(
        ([entry]) => {
          inView = !!entry?.isIntersecting && (!script.inProgress || entry.intersectionRatio >= threshold);
          if (inView) {
            for (const img of frame.querySelectorAll<HTMLImageElement>("[data-preview] img")) img.loading = "eager";
          }
          sync();
        },
        { threshold },
      );
      io.observe(frame);
      document.addEventListener("visibilitychange", onVisibility);
    };
    // After the page has painted and gone quiet: its text and Download button come first.
    const idle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 200));
    const cancelIdle = window.cancelIdleCallback ?? window.clearTimeout;
    const handle = idle(
      () =>
        void (document.fonts?.ready ?? Promise.resolve()).then(() => {
          if (!stopped) void start();
        }),
      { timeout: 1500 },
    );
    return () => {
      stopped = true;
      cancelIdle(handle);
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      player?.destroy();
      if (controlRef) controlRef.current = null;
    };
  }, [parts, script, ui, locale, loop, threshold, captionRef, controlRef]);

  const set =
    <K extends keyof AppParts>(key: K) =>
    (el: AppParts[K] | null) => {
      if (el) parts[key] = el;
    };
  const rowRef = (i: number) => (el: HTMLDivElement | null) => {
    if (el) parts.rows![i] = el;
  };
  // ChatTimeline gapAfterRow: 6 between assistant rows, 8 in a run of user rows or of cards, 20 otherwise.
  const gaps = script.rows.map((row, i) => {
    const prev = i === 0 ? "assistant" : script.rows[i - 1]!.kind;
    if (row.kind === "user") return prev === "user" ? "8" : "20";
    if (prev === "user") return "20";
    return row.kind === "card" && prev === "card" ? "8" : "6";
  });

  return (
    <>
      <div ref={frameRef} className={`${s.frame} ${t[theme]} ${className ?? ""}`} data-theme={theme} style={style} aria-hidden={labels ? undefined : true} suppressHydrationWarning>
        <div className={s.app} ref={appRef}>
          <div className={s.scroller} ref={set("scroller")} data-scroller="">
            <div className={s.column} data-ongoing={script.inProgress || undefined}>
              <div className={s.divider} aria-hidden="true">
                <span ref={dividerRef} suppressHydrationWarning>
                  {todayAt(locale, new Date(2026, 11, 10, 11, 40))}
                </span>
              </div>
              {/* WelcomeMessage: the first message a new chat opens with, its intro (the guide it leads into left out). */}
              {!script.inProgress && <div className={s.row} data-kind="assistant">
                <div className={`${s.bubble} ${s.assistant}`}>
                  {labels ? <span className={s.sr}>{`${labels.stella} `}</span> : null}
                  <Markdown text={ui.welcomeIntro} />
                </div>
              </div>}
              {script.rows.map((row, i) => {
                return (
                  <div key={i} ref={rowRef(i)} className={s.row} data-kind={row.kind === "user" ? "user" : "assistant"} data-gap={gaps[i]} data-scripted="" data-text={row.kind === "user" ? row.text : undefined}>
                    <AppRowView row={row} labels={labels} onPreview={onPreview} />
                  </div>
                );
              })}
              <div className={s.indicatorRow} ref={set("indicatorRow")} data-state="vacated" aria-hidden="true">
                <div className={s.indicator} ref={set("indicator")} hidden>
                  <span className={s.indicatorMark}>
                    <StellaCharacter size={24} state="thinking" eyeColor="var(--bg)" handleRef={mark} />
                  </span>
                  <span className={s.status} ref={set("status")} hidden />
                </div>
              </div>
            </div>
          </div>

          <div className={s.topbar} aria-hidden="true">
            <div className={s.topSide}>
              <div className={s.capsule} data-side="start">
                <span className={s.iconBtn}>
                  <Glyph name="bell" size={16} />
                </span>
                <span className={s.iconBtn}>
                  <Glyph name="clock" size={16} />
                </span>
              </div>
            </div>
            <div className={s.bubbleMark} ref={set("topBubble")}>
              <span className={s.bubbleMarkIcon}>
                <StellaCharacter size={22} eyeColor="var(--bg)" handleRef={topMark} />
              </span>
              <span ref={set("taskWide")} className={s.taskWide}>{taskLabel(ui, locale, 1)}</span>
              <span ref={set("taskNarrow")} className={s.taskNarrow}>1</span>
            </div>
            <div className={s.topSide}>
              <div className={s.capsule} data-side="end">
                <span className={`${s.ghostBtn} ${s.aiWide}`}>
                  <Glyph name="device" size={16} />
                  <span>AI</span>
                  <span className={s.badge}>
                    <Glyph name="markSmall" size={9} />
                  </span>
                </span>
                <span className={`${s.iconBtn} ${s.aiNarrow}`}>
                  <Glyph name="device" size={16} />
                  <span className={s.badge}>
                    <Glyph name="markSmall" size={9} />
                  </span>
                </span>
                <span className={s.ghostBtn}>
                  <Glyph name="settings" size={16} />
                  <span>{ACCOUNT_NAME}</span>
                </span>
              </div>
              <div className={s.round}>
                <Glyph name="windowMenu" size={15} />
              </div>
            </div>
          </div>

          <div className={s.stack} ref={set("stack")} aria-hidden="true">
            <div className={s.composer}>
              <div className={s.shell} ref={set("shell")}>
                <span className={s.add}>
                  <Glyph name="plus" size={18} />
                </span>
                <div className={s.field} ref={set("field")}>
                  <span ref={set("fieldText")} />
                  <i className={s.caret} ref={set("caret")} hidden />
                  <span className={s.placeholder} ref={set("placeholder")}>
                    {ui.placeholder}
                  </span>
                </div>
                <span className={s.tools}>
                  <span className={s.mic}>
                    <Glyph name="mic" size={18} />
                  </span>
                  <span className={s.send} ref={set("send")}>
                    <Glyph name="arrowUp" size={18} />
                  </span>
                </span>
              </div>
            </div>
            <div className={s.dock}>
              {(
                [
                  ["folder", ui.files],
                  ["views", ui.views],
                  ["stella", ui.stella],
                  ["search", ui.search],
                  ["mail", ui.email],
                  ["music", ui.music],
                ] as const
              ).map(([icon, label]) => (
                <span key={icon} className={s.dockItem}>
                  <Glyph name={icon} size={14} />
                  <span>{label}</span>
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
      <script dangerouslySetInnerHTML={{ __html: ARM_SCRIPT }} />
    </>
  );
}