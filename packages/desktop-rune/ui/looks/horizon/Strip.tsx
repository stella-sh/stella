import { useEffect, useReducer, type ReactNode } from "react";
import { useTheme } from "@/context/theme-context";
import { getPlatform } from "@/platform/desktop/platform";
import { Icon } from "../../kit";
import { useWindowFocus } from "../../shared/hooks/use-window-focus";
import { useLocale, useT } from "../../shared/i18n";
import { ThemeScope } from "../../theme";
import { useLookText, useSceneEvery } from "../seams";
import type { LookPlace, TopBarParts } from "../types";
import { sunDay } from "./astro";
import { now, onClockJump, place, skyNow } from "./clock";
import { FOOT, PLACES, ROW, STRIP_END, usePlan } from "./plan";
import { moonName, WORDS } from "./text";

const INK = "#f3f6fc";
const SOFT = "#f3f6fcb8";
const FAINT = "#f3f6fc2e";
const HOVER = "#ffffff1c";
const HELD = "#ffffff2b";
const BUTTON = 36;

export function Places({ places }: { places: LookPlace[] }) {
  const tr = useT();
  const p = usePlan();
  const at = p.wide ? { left: p.edge + p.column + PLACES.gap, bottom: ROW.centre - BUTTON / 2 } : { left: p.edge, bottom: (FOOT - BUTTON) / 2 - FOOT };
  return (
    <row id="horizon-places" role="toolbar" label={tr("app.looks.places")} absolute={at} gap={2} align="center" raise={3} noWindowDrag>
      {places.map((item) => {
        const lit = item.open || item.active;
        return (
          <row
            key={item.id}
            {...item.button}
            title={item.open ? undefined : item.label}
            titleSide="top"
            w={BUTTON}
            h={BUTTON}
            radius={BUTTON / 2}
            center
            shrink={false}
            fill={lit ? HELD : undefined}
            hoverFill={lit ? HELD : HOVER}
            pressFill={HELD}
            hoverGroup
            focusRing={{ width: 2, offset: 0, color: SOFT, radius: BUTTON / 2 }}
            motion={{ dur: 0.14, bounce: 0 }}
          >
            <Icon icon={item.icon} size={18} strokeWidth={1.6} color={lit ? INK : SOFT} hoverColor={INK} />
          </row>
        );
      })}
    </row>
  );
}

const READ = { size: 12.5, weight: 500, tracking: 0.2, features: "tnum", nowrap: true } as const;

const sunMark = (up: boolean) => [
  { d: "M1 11.5H13", stroke: SOFT, strokeWidth: 1.1, cap: "round" as const },
  { d: "M4 11.5a3 3 0 0 1 6 0", stroke: SOFT, strokeWidth: 1.1, cap: "round" as const },
  { d: up ? "M7 6V1.5M5 3.4l2-2 2 2" : "M7 1.5V6M5 4.1l2 2 2-2", stroke: INK, strokeWidth: 1.1, cap: "round" as const, join: "round" as const },
];

function moonMark(lit: number, waxing: boolean, north: boolean) {
  const r = 5.5;
  const bulge = Math.abs(1 - 2 * lit) * r;
  const turn = waxing === north ? 0 : 180;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-7 -7 14 14"><circle r="${r}" fill="${INK}" fill-opacity="0.2"/><path transform="rotate(${turn})" d="M0 ${-r}A${r} ${r} 0 0 1 0 ${r}A${bulge.toFixed(2)} ${r} 0 0 ${lit > 0.5 ? 1 : 0} 0 ${-r}Z" fill="${INK}"/></svg>`;
}

const Rule = () => <box w={1} h={14} fill={FAINT} shrink={false} />;

function Readouts({ level }: { level: number }) {
  const locale = useLocale();
  const words = useLookText(WORDS);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useSceneEvery(20_000, now);
  useWindowFocus();
  useEffect(() => onClockJump(redraw), []);
  if (level < 1) return null;
  const at = now();
  const sky = skyNow();
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const day = sunDay(at, place());
  const moon = moonName(words, sky.moon.age);
  const times: [boolean, number | null, string][] = [
    [true, day.rise, words.sunrise],
    [false, day.set, words.sunset],
  ];
  return (
    <row id="horizon-readouts" align="center" gap={14} shrink={false} inert={false}>
      <text {...READ} size={13} color={INK}>
        {clock.format(at)}
      </text>
      {level >= 2
        ? times.map(([up, time, name]) =>
            time === null ? null : (
              <row key={name} align="center" gap={5} title={name} titleSide="top">
                <vector w={14} h={13} viewBox={[14, 13]} paths={sunMark(up)} />
                <text {...READ} color={SOFT}>
                  {clock.format(time)}
                </text>
              </row>
            ),
          )
        : null}
      {level >= 2 ? (
        <row align="center" gap={6} title={level >= 3 ? undefined : moon} titleSide="top">
          <vector w={14} h={14} svg={moonMark(sky.moon.lit, sky.moon.age < 0.5, place().lat >= 0)} />
          {level >= 3 ? (
            <text {...READ} color={SOFT}>
              {moon}
            </text>
          ) : null}
        </row>
      ) : null}
    </row>
  );
}

function OnGround({ children }: { children: ReactNode }) {
  const { selectedThemeId } = useTheme();
  return (
    <ThemeScope themeId={selectedThemeId} mode="dark">
      {children}
    </ThemeScope>
  );
}

export function Almanac({ controls }: TopBarParts) {
  const p = usePlan();
  const mac = getPlatform() === "darwin";
  return (
    <>
      <box absolute={{ left: 0, top: 0, right: 0 }} h={40} windowDrag />
      <box absolute={mac ? { left: 16, top: 12 } : { right: 16, top: 12 }}>{controls.window}</box>
      <row id="horizon-almanac" absolute={{ right: p.wide ? STRIP_END : p.edge, bottom: p.wide ? ROW.centre - 19 : (FOOT - 38) / 2 }} h={38} align="center" gap={14} noWindowDrag>
        <OnGround>
          {controls.stella}
          <Readouts level={p.readouts} />
          {p.readouts > 0 ? <Rule /> : null}
          <row align="center" gap={2}>
            {controls.update}
            {controls.notifications}
            {controls.schedule}
            {controls.models}
            {controls.account}
            {controls.settings}
          </row>
        </OnGround>
      </row>
    </>
  );
}
