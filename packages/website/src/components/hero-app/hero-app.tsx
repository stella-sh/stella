"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import { StellaCharacter, type StellaMarkHandle } from "@/components/landing/stella-character";
import { HERO_ICONS, HERO_ICON_VIEWS } from "./app-icons.generated";
import type { HeroAppUi } from "./app-ui.generated";
import type { HeroExchange, HeroParts, HeroPlayer } from "./hero-player";
import s from "./hero-app.module.css";

export type { HeroAppUi };

/** The conversation the replica plays (English on every page, as the site's other app demos). */
const EXCHANGES: (HeroExchange & { reply: string })[] = [
  {
    you: "Find my flight confirmation in my email",
    steps: [
      { status: "Searching your email", pose: "searching" },
      { status: "Reading the confirmation", pose: "reading" },
    ],
    reply:
      "Your flight is **United 1542, SFO to JFK**, Friday at 7:05 AM. Confirmation code **K7XQ2M**. Want a check-in reminder Thursday night?",
  },
  {
    you: "Yes, and what's slowing my computer?",
    steps: [
      { status: "Setting a reminder", pose: "writing" },
      { status: "Checking what's running", pose: "working" },
    ],
    reply:
      "Reminder set for Thursday 7:00 PM.\n\n**Chrome** is using 6.1 GB of memory across 48 tabs. Want me to close the ones you haven't opened in a week?",
  },
];

/** The signed-in account's name on the top bar (ShellTopBarAccount shows the nickname or name). */
const ACCOUNT_NAME = "Sam";

function Glyph({ name, size, view = 24 }: { name: keyof typeof HERO_ICONS; size: number; view?: number }) {
  const box = HERO_ICON_VIEWS[name] ?? view;
  return <svg width={size} height={size} viewBox={`0 0 ${box} ${box}`} aria-hidden="true" dangerouslySetInnerHTML={{ __html: HERO_ICONS[name] }} />;
}

function Bold({ text }: { text: string }) {
  return text.split(/(\*\*[^*]+\*\*)/).map((part, i) => (part.startsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong> : part));
}

function Reply({ text }: { text: string }) {
  return text.split(/\n\n+/).map((para, i) => (
    <p key={i}>
      <Bold text={para} />
    </p>
  ));
}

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

type Props = {
  ui: HeroAppUi;
  locale: string;
  className?: string;
  style?: CSSProperties;
};

export function HeroApp({ ui, locale, className, style }: Props) {
  const frameRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<HTMLDivElement>(null);
  const mark = useRef<StellaMarkHandle | null>(null);
  const parts = useRef<Partial<HeroParts>>({ rows: [] });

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
    const label = parts.current.dividerLabel;
    if (label) label.dataset.label = todayAt(locale);
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let player: HeroPlayer | null = null;
    let io: IntersectionObserver | null = null;
    let inView = false;
    let pageVisible = document.visibilityState === "visible";
    const sync = () => player?.setVisible(inView && pageVisible);
    const onVisibility = () => {
      pageVisible = document.visibilityState === "visible";
      sync();
    };
    const showStill = () => {
      // Reduced motion: the whole conversation, settled at its end.
      const p = parts.current as HeroParts;
      for (const row of p.rows) row.hidden = false;
      p.chips.hidden = true;
      p.empty.hidden = true;
      p.divider.hidden = false;
      p.scroller.style.setProperty("--clear", `${p.stack.offsetHeight - 2}px`);
      if (label?.dataset.label) label.textContent = label.dataset.label;
      const toEnd = () => (p.scroller.scrollTop = p.scroller.scrollHeight);
      toEnd();
      void document.fonts?.ready.then(toEnd);
    };
    const start = async () => {
      if (reduce.matches) return showStill();
      // The player loads on its own, after the hero is up: none of it is in the page's first script.
      const { playHero } = await import("./hero-player");
      if (stopped) return;
      player = playHero({ ...(parts.current as HeroParts), mark }, EXCHANGES, false);
      io = new IntersectionObserver(
        ([entry]) => {
          inView = entry?.isIntersecting ?? false;
          sync();
        },
        { threshold: 0.2 },
      );
      io.observe(frame);
      document.addEventListener("visibilitychange", onVisibility);
    };
    // After the page has painted and gone quiet: the hero's text and Download button come first.
    const idle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 200));
    const cancelIdle = window.cancelIdleCallback ?? window.clearTimeout;
    let stopped = false;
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
    };
  }, [locale]);

  const set =
    <K extends keyof HeroParts>(key: K) =>
    (el: HeroParts[K] | null) => {
      if (el) parts.current[key] = el;
    };
  const classes = { statusLayer: s.statusLayer!, shine: s.shine!, paused: s.paused! };
  parts.current.classes = classes;
  let row = 0;
  const rowRef = (i: number) => (el: HTMLDivElement | null) => {
    if (el) parts.current.rows![i] = el;
  };

  return (
    <div ref={frameRef} className={`${s.frame} ${className ?? ""}`} style={style} aria-hidden="true">
      <div className={s.app} ref={(el) => void ((appRef.current = el), el && (parts.current.frame = el))}>
        <div className={s.scroller} ref={set("scroller")}>
          <div className={s.column}>
            <div className={s.divider} ref={set("divider")} hidden>
              <span ref={set("dividerLabel")} suppressHydrationWarning>
                {todayAt(locale, new Date(2026, 11, 10, 11, 40))}
              </span>
            </div>
            {EXCHANGES.map((ex, n) => {
              const u = row++;
              const r = row++;
              return [
                <div key={`u${n}`} ref={rowRef(u)} className={s.row} data-kind="user" data-gap={n === 0 ? undefined : "20"} hidden>
                  <div className={`${s.bubble} ${s.user}`}>{ex.you}</div>
                </div>,
                <div key={`a${n}`} ref={rowRef(r)} className={s.row} data-kind="assistant" data-gap="20" hidden>
                  <div className={`${s.bubble} ${s.assistant}`}>
                    <Reply text={ex.reply} />
                  </div>
                </div>,
              ];
            })}
            <div className={s.indicatorRow} ref={set("indicatorRow")} data-state="vacated">
              <div className={s.indicator} ref={set("indicator")} hidden>
                <span className={s.indicatorMark}>
                  <StellaCharacter size={24} state="thinking" eyeColor="#ffffff" handleRef={mark} />
                </span>
                <span className={s.status} ref={set("status")} hidden />
              </div>
            </div>
          </div>
          <div className={s.empty} ref={set("empty")}>
            {ui.empty}
          </div>
        </div>

        <div className={s.topbar}>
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
          <div className={s.bubbleMark}>
            <StellaCharacter size={22} eyeColor="#ffffff" />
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

        <div className={s.stack} ref={set("stack")}>
          <div className={s.chips} ref={set("chips")}>
            <span className={s.chip}>
              <Glyph name="folderOpen" size={14} />
              {ui.downloads}
            </span>
            <span className={s.chip}>
              <Glyph name="monitor" size={14} />
              {ui.computer}
            </span>
            <span className={s.chip} data-look="">
              <Glyph name="palette" size={14} />
              {ui.look}
              <Glyph name="chevronUp" size={13} />
            </span>
          </div>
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
  );
}