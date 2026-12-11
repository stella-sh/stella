import { useEffect, useReducer, useSyncExternalStore } from "react";
import { useWindowFocus } from "../../shared/hooks/use-window-focus";
import { useLocale, useT } from "../../shared/i18n";
import { useTokens } from "../../theme/ThemeProvider";
import { useLookText, useSceneEvery } from "../seams";
import { sunDay } from "./astro";
import { now, onClockJump, place, skyNow } from "./clock";
import { clamp } from "./colour";
import { usePlan } from "./plan";
import { noteEmptyChat, rest } from "./rest";
import { phaseName, WORDS } from "./text";

const W = 232;
const H = 60;
const DAY = 86_400_000;

/** The day as a small instrument: the sun's arc from sunrise to sunset over a horizon line, the night's below, and where it is now. */
function dayArc(u: number, night: boolean, ink: string, accent: string) {
  const foot = 14;
  const y0 = night ? 22 : 44;
  const span = W - foot * 2;
  const curve = (up: number) => `M${foot} ${y0}Q${W / 2} ${y0 - up * 2} ${W - foot} ${y0}`;
  const t = clamp(u);
  const rise = night ? -15 : 38;
  const x = foot + span * t;
  const y = y0 - rise * 4 * t * (1 - t);
  return [
    { d: `M0 ${y0}H${W}`, stroke: ink, strokeWidth: 1, opacity: 0.3 },
    { d: curve(rise), stroke: ink, strokeWidth: 1, opacity: night ? 0.3 : 0.55, cap: "round" as const },
    { d: `M${foot} ${y0}h.01M${W - foot} ${y0}h.01`, stroke: ink, strokeWidth: 4, cap: "round" as const, opacity: 0.7 },
    { d: `M${x.toFixed(1)} ${y.toFixed(1)}h.01`, stroke: accent, strokeWidth: 15, cap: "round" as const, opacity: 0.22 },
    { d: `M${x.toFixed(1)} ${y.toFixed(1)}h.01`, stroke: accent, strokeWidth: 7, cap: "round" as const },
  ];
}

export function EmptyChat() {
  const t = useTokens();
  const say = useT();
  const locale = useLocale();
  const words = useLookText(WORDS);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useSceneEvery(60_000, now);
  useWindowFocus();
  useEffect(() => onClockJump(redraw), []);
  const resting = useSyncExternalStore(rest.subscribe, rest.resting, rest.resting);

  useEffect(() => {
    noteEmptyChat(true);
    return () => noteEmptyChat(false);
  }, []);

  const at = now();
  const sky = skyNow();
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const day = sunDay(at, place());
  const up = day.rise !== null && day.set !== null && at >= day.rise && at < day.set;
  let from = day.rise;
  let to = day.set;
  if (!up && day.rise !== null && day.set !== null) {
    from = at < day.rise ? sunDay(at - DAY, place()).set : day.set;
    to = at < day.rise ? day.rise : sunDay(at + DAY, place()).rise;
  }
  const ink = t.c.textStrong;
  const { wide, edge, readouts } = usePlan();
  const side = wide ? "start" : "center";
  const labelled = !wide || readouts < 2;
  return (
    <col w="full" py={30} px={wide ? edge : 20} align={side} inert>
      <col gap={16} align={side} opacity={resting ? 0 : 1} motion={{ dur: resting ? 1.4 : 0.3, bounce: 0 }}>
        <text size={40} lineHeight={46} weight={300} tracking={-0.6} color={ink} textAlign={side}>
          {phaseName(words, sky)}
        </text>
        {from !== null && to !== null ? (
          <col w={W} gap={2} mt={up ? 6 : 0}>
            <vector w={W} h={H} viewBox={[W, H]} cache paths={dayArc((at - from) / (to - from), !up, ink, t.c.primary)} />
            {labelled ? (
              <row w={W} justify="between" mt={up ? -10 : -16}>
                <col gap={1} align="start">
                  <text size={10} weight={500} tracking={1.6} color={t.c.textWeak} textCase="upper">
                    {up ? words.sunrise : words.sunset}
                  </text>
                  <text size={13} weight={500} color={ink}>
                    {clock.format(from)}
                  </text>
                </col>
                <col gap={1} align="end">
                  <text size={10} weight={500} tracking={1.6} color={t.c.textWeak} textCase="upper">
                    {up ? words.sunset : words.sunrise}
                  </text>
                  <text size={13} weight={500} color={ink}>
                    {clock.format(to)}
                  </text>
                </col>
              </row>
            ) : null}
          </col>
        ) : null}
        <text size={14} color={t.c.textWeak} textAlign={side} mt={labelled ? 6 : up ? -4 : 0}>
          {say("app.chat.timeline.empty")}
        </text>
      </col>
    </col>
  );
}
