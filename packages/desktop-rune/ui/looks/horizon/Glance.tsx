import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useDisplayPanelOpen } from "../../features/workspace-display/tab-store";
import { useViewport } from "../../kit/viewport";
import { useLocale } from "../../shared/i18n";
import { useTokens } from "../../theme/ThemeProvider";
import { useLookText, useSceneIdle, wakeScene } from "../seams";
import { useLookState } from "../store";
import { sunDay } from "./astro";
import { easeWithDusk, now, place, scrubbed, skyNow } from "./clock";
import { usePlan } from "./plan";
import { rest, setPresence } from "./rest";
import { moonName, WORDS } from "./text";

/** How long a conversation is left alone before the sky comes forward over it. */
const QUIET_MS = 180_000;
/** How long an empty chat is left alone before it does. */
const EMPTY_MS = 8000;
const SLACK_MS = 500;

function useDuskEase() {
  const tokens = useTokens();
  const last = useRef(tokens);
  if (last.current === tokens) return;
  last.current = tokens;
  easeWithDusk();
}

const CELL = 112;

/**
 * The pointer stirring over the resting interface. The engine reports crossings, not moves, and
 * takes presses straight through an element that only listens for them: a grid of cells hears the
 * pointer cross from one to the next. The first report is the cell it was already resting in.
 */
function Stir() {
  const grid = useViewport((w, h) => `${Math.ceil(w / CELL)}x${Math.ceil(h / CELL)}`);
  const cells = useMemo(() => {
    const [cols, rows] = grid.split("x").map(Number) as [number, number];
    return Array.from({ length: cols * rows }, (_, i) => ({ left: (i % cols) * CELL, top: Math.floor(i / cols) * CELL }));
  }, [grid]);
  const settled = useRef(false);
  const stir = () => {
    if (settled.current) wakeScene();
    settled.current = true;
  };
  return (
    <>
      {cells.map((at) => (
        <box key={`${at.left}:${at.top}`} absolute={at} w={CELL} h={CELL} onHover={stir} />
      ))}
    </>
  );
}

/**
 * The idle glance: left alone, the interface steps back and the sky comes forward with the hour,
 * the day, the sun's times and the moon. It is drawn over the app but takes no presses, and the
 * interface underneath stays where it is, so the first move brings everything back as it was.
 */
export function Glance() {
  useDuskEase();
  const idle = useSceneIdle();
  const panel = useDisplayPanelOpen();
  const trying = useLookState().tryOn !== null;
  const resting = useSyncExternalStore(rest.subscribe, rest.resting, rest.resting);
  const locale = useLocale();
  const words = useLookText(WORDS);
  const { field } = usePlan();
  const [at, setAt] = useState(now);

  useEffect(() => {
    if (!idle || panel) return setPresence(1);
    const level = trying ? 0.3 : 0.14;
    const leftAt = Date.now();
    const settle = () => {
      const left = Date.now() - leftAt + SLACK_MS;
      const quiet = rest.emptyChat() ? left >= EMPTY_MS : !trying && left >= QUIET_MS && Date.now() - rest.latestMessage() > QUIET_MS;
      if (quiet && scrubbed() === 0) setPresence(level);
    };
    const first = setTimeout(settle, rest.emptyChat() ? EMPTY_MS : QUIET_MS);
    const again = setInterval(settle, 20_000);
    return () => {
      clearTimeout(first);
      clearInterval(again);
    };
  }, [idle, panel, trying]);

  useEffect(() => () => setPresence(1), []);

  useEffect(() => {
    if (!resting) return;
    setAt(now());
    const timer = setInterval(() => setAt(now()), 15_000);
    return () => clearInterval(timer);
  }, [resting]);

  if (!resting) return null;
  const sky = skyNow();
  const ink = sky.dark ? "#f6f8ff" : "#0b2147";
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const parts = clock.formatToParts(at);
  const time = parts
    .filter((p) => p.type !== "dayPeriod")
    .map((p) => p.value)
    .join("")
    .trim();
  const period = parts.find((p) => p.type === "dayPeriod")?.value ?? "";
  const date = new Intl.DateTimeFormat(locale, { weekday: "long", month: "long", day: "numeric" }).format(at);
  const day = sunDay(at, place());
  const line = [day.rise !== null ? `${words.sunrise} ${clock.format(day.rise)}` : "", day.set !== null ? `${words.sunset} ${clock.format(day.set)}` : "", moonName(words, sky.moon.age)].filter(Boolean);
  return (
    <>
      <Stir />
      <col absolute={{ left: field, right: 0, top: 0, bottom: 0 }} pt={64} align="center" gap={10} inert enter={{ opacity: 0, y: 10, dur: 2.2, bounce: 0 }} exit={{ opacity: 0, dur: 0.25, bounce: 0 }}>
        <box h="12%" />
        <row align="start" gap={8}>
          <text size={128} lineHeight={132} weight={200} tracking={-4} color={ink}>
            {time}
          </text>
          {period ? (
            <text size={20} weight={400} tracking={1} color={ink} opacity={0.72} mt={26}>
              {period}
            </text>
          ) : null}
        </row>
        <text size={15} weight={500} tracking={2.6} color={ink} opacity={0.86} textCase="upper" textAlign="center">
          {date}
        </text>
        <row gap={14} align="center" mt={8} wrap justify="center" px={24}>
          {line.map((part, i) => (
            <row key={part} gap={14} align="center">
              {i > 0 ? <box w={3} h={3} radius={2} fill={ink} opacity={0.4} /> : null}
              <text size={13} weight={400} tracking={0.3} color={ink} opacity={0.8}>
                {part}
              </text>
            </row>
          ))}
        </row>
      </col>
    </>
  );
}
