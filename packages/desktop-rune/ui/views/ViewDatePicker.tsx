// A view's `<DatePicker>`: a field that opens a month calendar (or the calendar alone, `inline`),
// for one day, a day and time, or a range. Values are calendar strings (@stella/views/dates), so
// the same day shows on every device. The same file draws on the web through the DOM host.
import { useEffect, useMemo, useState } from "react";
import {
  addMonths,
  compareYmd,
  dateLabel,
  dayBlocked,
  formatDateValue,
  monthGrid,
  monthTitle,
  parseDateValue,
  parseRange,
  pickDay,
  rangeLabel,
  sameDay,
  timeLabel,
  timeSlots,
  todayYmd,
  weekStart,
  weekdayNames,
  ymdKey,
  type Ymd,
} from "@stella/views/dates";
import { Icon, Icons, Popover, type IconData } from "../kit";
import { font, fontSize, look, mix, OffSurface, radius as radii, useTokens, type Tokens } from "../theme";
import { iconNamed } from "./ViewRenderer";

const TEXT = look(fontSize.sm, 400, { lh: 1.5 });
/** A time row and the gap under it. */
const TIME_ROW = 32;
const LABEL = look(fontSize.sm, font.emphasisWeight, { lh: 1.5 });
const DAY = look(fontSize.sm, 400, { lh: 1.3 });
const HEAD = look(fontSize.md, 600, { lh: 1.4 });
const WEEKDAY = look(fontSize.xs, 500, { lh: 1.3 });
const CELL = 36;

type Change = ((value?: unknown) => void) | undefined;

type Picked = { start: Ymd | null; end: Ymd | null; hour: number; minute: number };

function picked(p: Record<string, unknown>): Picked {
  if (p.range) {
    const r = parseRange(p.value);
    return { ...r, hour: 9, minute: 0 };
  }
  const v = parseDateValue(p.value);
  return { start: v.date, end: null, hour: v.hour, minute: v.minute };
}

export function ViewDatePicker({ id, p, onChange, fill }: { id: string; p: Record<string, unknown>; onChange: Change; fill: { w?: number | "full" | "fit" | `${number}%`; grow?: number; basis?: number; minW?: number } }) {
  const t = useTokens();
  const [open, setOpen] = useState(false);
  const state = picked(p);
  const disabled = Boolean(p.disabled);
  const time = Boolean(p.time) && !p.range;
  const text = p.range ? rangeLabel(state.start, state.end) : state.start ? dateLabel(state.start, time, state.hour, state.minute) : "";
  const placeholder = typeof p.placeholder === "string" ? p.placeholder : p.range ? "Pick dates" : time ? "Pick a date and time" : "Pick a date";
  const choose = (value: unknown, done: boolean) => {
    onChange?.(value);
    if (done) setOpen(false);
  };
  if (p.inline) {
    return (
      <col gap={6} {...fill}>
        {typeof p.label === "string" ? <text {...LABEL} color={t.c.mutedForeground}>{p.label}</text> : null}
        <col radius={radii.lg} border={t.c.border} pad={12 + 1} w="fit" fill={t.c.background}>
          <Calendar id={id} p={p} state={state} t={t} disabled={disabled} onPick={(value) => onChange?.(value)} />
        </col>
      </col>
    );
  }
  return (
    <col gap={4} {...fill}>
      {typeof p.label === "string" ? <text {...LABEL} color={t.c.mutedForeground}>{p.label}</text> : null}
      <Popover
        id={id}
        open={open && !disabled}
        onOpenChange={setOpen}
        side="bottom"
        align="start"
        width={7 * CELL + 26}
        trigger={(trig) => (
          <row
            id={trig.id}
            role="button"
            label={typeof p.label === "string" ? p.label : placeholder}
            expanded={trig.open}
            disabled={disabled}
            focusable={!disabled}
            focusRing={{ width: 2, offset: 2, color: t.c.ring }}
            w="full"
            minW={160}
            h={32}
            px={10 + 1}
            gap={8}
            align="center"
            radius={radii.md}
            border={t.c.border}
            fill={trig.open ? mix(t.c.foreground, 9, t.c.background) : t.c.background}
            hoverFill={mix(t.c.foreground, 5, t.c.background)}
            cursor={disabled ? "default" : "pointer"}
            opacity={disabled ? 0.5 : 1}
            {...(disabled ? {} : { onPress: trig.toggle })}
          >
            <Icon icon={iconNamed("calendar") ?? Icons.stella.Clock} size={14} color={t.c.textWeak} />
            <text {...TEXT} color={text ? t.c.foreground : t.c.textWeak} grow={1} nowrap truncate>
              {text || placeholder}
            </text>
          </row>
        )}
      >
        <OffSurface>
          <PopoverCalendar id={`${id}-cal`} p={p} state={state} disabled={disabled} onPick={choose} />
        </OffSurface>
      </Popover>
    </col>
  );
}

function PopoverCalendar(props: { id: string; p: Record<string, unknown>; state: Picked; disabled: boolean; onPick: (value: unknown, done: boolean) => void }) {
  return <Calendar {...props} t={useTokens()} />;
}

function Calendar({ id, p, state, t, disabled, onPick }: { id: string; p: Record<string, unknown>; state: Picked; t: Tokens; disabled: boolean; onPick: (value: unknown, done: boolean) => void }) {
  const today = todayYmd();
  const anchor = state.end ?? state.start ?? today;
  const [month, setMonth] = useState({ y: anchor.y, m: anchor.m });
  const [pane, setPane] = useState<"days" | "times">("days");
  const [hover, setHover] = useState<Ymd | null>(null);
  // A new value from the view (another device, a reset) shows its month.
  const anchorKey = ymdKey(anchor);
  useEffect(() => setMonth({ y: anchor.y, m: anchor.m }), [anchorKey]);
  const first = useMemo(() => weekStart(), []);
  const names = useMemo(() => weekdayNames(first), [first]);
  const grid = useMemo(() => monthGrid(month.y, month.m, first), [month.y, month.m, first]);
  const dayLabels = useMemo(() => grid.map(({ date }) => dateLabel(date, false, 0, 0)), [grid]);
  const titleText = useMemo(() => monthTitle(month.y, month.m), [month.y, month.m]);
  const slots = useMemo(() => (pane === "times" ? timeSlots(p.minuteStep) : []), [pane, p.minuteStep]);
  const time = Boolean(p.time) && !p.range;
  const accent = t.c.interactive;
  const onAccent = t.c.primaryForeground;
  const calColors = useMemo(
    () => ({
      btnHover: mix(t.c.foreground, 6, "transparent"),
      dayHover: mix(t.c.foreground, 7, "transparent"),
      blockedText: mix(t.c.foreground, 28, t.c.background),
      bandFill: mix(accent, 16, "transparent"),
      todayBorder: mix(accent, 45, "transparent"),
      timeFill: mix(t.c.foreground, 5, "transparent"),
      timeHover: mix(t.c.foreground, 8, "transparent"),
    }),
    [t, accent],
  );
  // While a range has only its start, the days up to the pointer show as the range it would make.
  const rangeEnd = p.range && state.start && !state.end && hover && compareYmd(hover, state.start) >= 0 ? hover : state.end;
  const inRange = (d: Ymd) => !!p.range && !!state.start && !!rangeEnd && compareYmd(d, state.start) > 0 && compareYmd(d, rangeEnd) < 0;
  const nav = (by: number) => setMonth(addMonths(month.y, month.m, by));
  const button = (key: string, icon: IconData, label: string, onPress: () => void) => (
    <box id={`${id}-${key}`} w={28} h={28} radius={radii.md} center cursor="pointer" role="button" label={label} hoverFill={calColors.btnHover} onPress={onPress}>
      <Icon icon={icon} size={14} color={t.c.foreground} />
    </box>
  );
  // The times open on the chosen one (or the nearest slot), two rows down from the top.
  useEffect(() => {
    if (pane !== "times") return;
    const want = state.hour * 60 + state.minute;
    const list = timeSlots(p.minuteStep);
    let at = 0;
    list.forEach((s, i) => { if (Math.abs(s.hour * 60 + s.minute - want) < Math.abs(list[at]!.hour * 60 + list[at]!.minute - want)) at = i; });
    if (at > 2) void stella.engine.scroll.to(`${id}-times`, (at - 2) * TIME_ROW, { spring: 0 });
  }, [pane]);
  if (pane === "times") {
    return (
      <col gap={8} w={7 * CELL}>
        <row align="center" gap={6}>
          {button("back", Icons.stella.ChevronLeft, "Back to the calendar", () => setPane("days"))}
          <text {...HEAD} color={t.c.foreground}>{state.start ? dateLabel(state.start, false, 0, 0) : "Time"}</text>
        </row>
        <col id={`${id}-times`} scrollY maxH={6 * CELL + 24} gap={2}>
          {slots.map((s) => {
            const on = s.hour === state.hour && s.minute === state.minute;
            return (
              <row
                key={`${s.hour}:${s.minute}`}
                id={`${id}-t${s.hour}-${s.minute}`}
                h={TIME_ROW - 2}
                px={10}
                align="center"
                radius={radii.md}
                cursor="pointer"
                fill={on ? accent : undefined}
                hoverFill={on ? undefined : calColors.btnHover}
                role="option"
                selected={on}
                onPress={() => {
                  setPane("days");
                  onPick(formatDateValue(state.start ?? today, true, s.hour, s.minute), true);
                }}
              >
                <text {...TEXT} color={on ? onAccent : t.c.foreground}>{timeLabel(s.hour, s.minute)}</text>
              </row>
            );
          })}
        </col>
      </col>
    );
  }
  return (
    <col gap={6} w={7 * CELL} opacity={disabled ? 0.5 : 1} inert={disabled}>
      <row align="center" gap={2}>
        <text {...HEAD} color={t.c.foreground} grow={1} nowrap>{titleText}</text>
        {month.y !== today.y || month.m !== today.m ? (
          <box id={`${id}-today`} h={28} px={8} radius={radii.md} center cursor="pointer" role="button" hoverFill={calColors.btnHover} onPress={() => setMonth({ y: today.y, m: today.m })}>
            <text {...LABEL} color={t.c.textWeak}>Today</text>
          </box>
        ) : null}
        {button("prev", Icons.stella.ChevronLeft, "Previous month", () => nav(-1))}
        {button("next", Icons.stella.ChevronRight, "Next month", () => nav(1))}
      </row>
      <row>
        {names.map((n, i) => (
          <text key={i} {...WEEKDAY} w={CELL} textAlign="center" color={t.c.textWeak}>{n}</text>
        ))}
      </row>
      <col columns={7} w={7 * CELL} rowGap={2} {...(p.range ? { onHover: (inside: boolean) => (!inside ? setHover(null) : undefined) } : {})}>
        {grid.map(({ date, inMonth }, idx) => {
          const blocked = dayBlocked(date, p.min, p.max);
          const isStart = sameDay(date, state.start);
          const isEnd = sameDay(date, rangeEnd ?? null);
          const chosen = isStart || isEnd;
          const between = inRange(date);
          const isToday = sameDay(date, today);
          const color = chosen ? onAccent : blocked ? calColors.blockedText : !inMonth ? t.c.textWeak : isToday ? accent : t.c.foreground;
          // A range's ends and the days between join into one band.
          const band = p.range && state.start && rangeEnd && !sameDay(state.start, rangeEnd) && (between || chosen);
          const corners: [number, number, number, number] | undefined = band ? (isStart ? [CELL / 2, 0, 0, CELL / 2] : isEnd ? [0, CELL / 2, CELL / 2, 0] : [0, 0, 0, 0]) : undefined;
          return (
            <box key={ymdKey(date)} w={CELL} h={CELL - 2} {...(band ? { fill: calColors.bandFill, corners } : {})}>
              <box
                id={`${id}-d${ymdKey(date)}`}
                w={CELL}
                h={CELL - 2}
                radius={(CELL - 2) / 2}
                center
                role="button"
                label={dayLabels[idx]}
                selected={chosen}
                fill={chosen ? accent : undefined}
                border={isToday && !chosen ? calColors.todayBorder : undefined}
                {...(blocked
                  ? { cursor: "default" as const }
                  : {
                      cursor: "pointer" as const,
                      hoverFill: chosen ? undefined : calColors.dayHover,
                      onPress: () => {
                        const next = pickDay(date, p, state);
                        if (time && !next.done) setPane("times");
                        onPick(next.value, next.done);
                      },
                      ...(p.range ? { onHover: (inside: boolean) => (inside ? setHover(date) : undefined) } : {}),
                    })}
              >
                <text {...DAY} weight={chosen || isToday ? 600 : 400} color={color}>{String(date.d)}</text>
              </box>
            </box>
          );
        })}
      </col>
      {time ? (
        <row id={`${id}-time`} h={32} mt={4} px={10} align="center" justify="between" radius={radii.md} fill={calColors.timeFill} cursor="pointer" role="button" hoverFill={calColors.timeHover} onPress={() => setPane("times")}>
          <text {...LABEL} color={t.c.textWeak}>Time</text>
          <row gap={4} align="center">
            <text {...TEXT} color={t.c.foreground}>{timeLabel(state.hour, state.minute)}</text>
            <Icon icon={Icons.stella.ChevronRight} size={12} color={t.c.textWeak} />
          </row>
        </row>
      ) : null}
    </col>
  );
}
