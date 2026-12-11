import { useId, useRef, useState } from "react";
import { font, fontSize, layer, look, mix, radius, useTokens } from "../theme";
import { DISABLED_OPACITY } from "./Button";
import { Icon, Icons } from "./icons";
import { FIELD_H, FIELD_RADIUS, fieldEdge, fieldLook } from "./TextField";
import { useOverlayRaise } from "./overlay-floor";

type Segment = "hour" | "minute" | "period";
const SEGMENTS: Segment[] = ["hour", "minute", "period"];
const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
const KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Delete", "a", "p", "A", "P", ...DIGITS];
const SEGMENT_TEXT = look(fontSize.base, font.sansWeight, { lh: 1.43 });
const OPTION_TEXT = look(fontSize.base, font.sansWeight);

const parse = (value: string) => {
  const m = value.match(/^(\d{1,2}):(\d{2})/);
  return m ? { h: Math.min(23, +m[1]), m: Math.min(59, +m[2]) } : null;
};
const pad = (n: number) => String(n).padStart(2, "0");
const toValue = (h: number, m: number) => `${pad(h)}:${pad(m)}`;

export type TimeInputProps = {
  id?: string;
  /** `HH:MM`, 24-hour. */
  value: string;
  onValueChange: (next: string) => void;
  label?: string;
  disabled?: boolean;
};

/**
 * Stella's time field: the boxed field's look (32 tall, 10 corner, 13 text) holding `hh : mm AM`
 * segments edited with arrows and digits, and a clock button that opens hour / minute / AM-PM
 * columns. Its segments stay left to right in an RTL page.
 */
const FIELD_MOTION = { dur: 0.12 } as const;

export function TimeInput({ id, value, onValueChange, label, disabled }: TimeInputProps) {
  const t = useTokens();
  const c = t.c;
  const f = fieldLook(t);
  const auto = useId();
  const base = id ?? `time${auto}`;
  // The segment being edited, and the segment element the engine has focused. Typing a full hour
  // moves both on to the minute, but the halo follows only the engine's focus, so it goes as soon
  // as focus leaves the field whatever segment the edit had reached.
  const [focus, setFocusState] = useState<Segment | null>(null);
  const [owner, setOwner] = useState<Segment | null>(null);
  const focusRef = useRef<Segment | null>(null);
  const setFocus = (next: Segment) => {
    focusRef.current = next;
    setFocusState(next);
  };
  const moveTo = (next: Segment) => {
    setTyped("");
    setFocus(next);
    void stella.engine.focus(`${base}-${next}`);
  };
  const [typed, setTyped] = useState("");
  const [open, setOpen] = useState(false);
  const pickerRaise = useOverlayRaise(layer.popover);
  const time = parse(value);
  const h12 = time ? time.h % 12 || 12 : null;
  const period = time ? (time.h < 12 ? "AM" : "PM") : null;

  const set = (h: number, m: number) => onValueChange(toValue(((h % 24) + 24) % 24, ((m % 60) + 60) % 60));
  const step = (segment: Segment, delta: number) => {
    const cur = time ?? { h: 0, m: 0 };
    if (segment === "hour") set(cur.h + delta, cur.m);
    else if (segment === "minute") set(cur.h, cur.m + delta);
    else set(cur.h + 12, cur.m);
  };
  const typeDigit = (segment: Segment, digit: string) => {
    const cur = time ?? { h: 0, m: 0 };
    const next = typed + digit;
    if (segment === "hour") {
      const n = Math.max(1, Math.min(12, +next));
      const pm = cur.h >= 12;
      set((n % 12) + (pm ? 12 : 0), cur.m);
      if (next.length >= 2 || +next > 1) moveTo("minute");
      else setTyped(next);
    } else if (segment === "minute") {
      set(cur.h, Math.min(59, +next));
      if (next.length >= 2 || +next > 5) moveTo("period");
      else setTyped(next);
    }
  };
  const onKey = (key: string) => {
    if (disabled || !focus || !owner) return;
    const i = SEGMENTS.indexOf(focus);
    if (key === "ArrowUp") step(focus, 1);
    else if (key === "ArrowDown") step(focus, -1);
    else if (key === "ArrowRight") moveTo(SEGMENTS[Math.min(2, i + 1)]);
    else if (key === "ArrowLeft") moveTo(SEGMENTS[Math.max(0, i - 1)]);
    else if (DIGITS.includes(key)) typeDigit(focus, key);
    else if (focus === "period" && /^[ap]$/i.test(key)) {
      const cur = time ?? { h: 0, m: 0 };
      const wantPm = key.toLowerCase() === "p";
      if (wantPm !== cur.h >= 12) set(cur.h + 12, cur.m);
    }
  };

  const segment = (name: Segment, text: string) => (
    <text
      id={`${base}-${name}`}
      focusable={!disabled}
      keys={KEYS}
      onKey={(k) => onKey(k.key)}
      onFocus={(focused) => {
        setOwner((cur) => (focused ? name : cur === name ? null : cur));
        if (focused && focusRef.current !== name) {
          setTyped("");
          setFocus(name);
        }
      }}
      onPress={() => {
        if (!disabled) moveTo(name);
      }}
      fill={owner && focus === name && !disabled ? c.selectFill : undefined}
      color={owner && focus === name && !disabled ? c.selectText : c.textStrong}
      radius={radius.xs}
      {...SEGMENT_TEXT}
      features="'tnum' 1"
      nowrap
    >
      {text}
    </text>
  );

  return (
    <row id={base} dir="ltr" w={120} shrink={false} h={FIELD_H} pl={12} pr={4} align="center" radius={FIELD_RADIUS} fill={f.fill} {...fieldEdge(t, { focused: owner !== null && !disabled, disabled })} motion={FIELD_MOTION} opacity={disabled ? DISABLED_OPACITY : undefined} label={label}>
      <row grow={1} shrink minW={0} align="center">
        {segment("hour", h12 === null ? "--" : pad(h12))}
        <text {...SEGMENT_TEXT} color={c.textStrong} px={1}>
          :
        </text>
        {segment("minute", time ? pad(time.m) : "--")}
        <text {...SEGMENT_TEXT}> </text>
        {segment("period", period ?? "--")}
      </row>
      <box id={`${base}-picker`} role="button" w={24} h={24} center radius={radius.full} hover={disabled ? undefined : t.c.ghostHover} onPress={disabled ? undefined : () => setOpen(!open)} label={label}>
        <Icon icon={Icons.stella.Clock} size={14} color={c.textMuted} />
      </box>
      {open ? (
        <row anchor={{ to: `${base}-picker`, side: "bottom", align: "end", gap: 4 }} raise={pickerRaise} modal={{ clickOutside: true }} onDismiss={() => setOpen(false)} fill={c.popover} border={c.border} radius={radius.md} shadows={t.shadow.lg} pad={5} gap={2} h={220}>
          <TimeColumn values={Array.from({ length: 12 }, (_, i) => pad(i + 1))} selected={h12 === null ? null : pad(h12)} onPick={(v) => set((+v % 12) + ((time?.h ?? 0) >= 12 ? 12 : 0), time?.m ?? 0)} />
          <TimeColumn values={Array.from({ length: 60 }, (_, i) => pad(i))} selected={time ? pad(time.m) : null} onPick={(v) => set(time?.h ?? 0, +v)} />
          <TimeColumn values={["AM", "PM"]} selected={period} onPick={(v) => set(((time?.h ?? 0) % 12) + (v === "PM" ? 12 : 0), time?.m ?? 0)} />
        </row>
      ) : null}
    </row>
  );
}

function TimeColumn({ values, selected, onPick }: { values: string[]; selected: string | null; onPick: (value: string) => void }) {
  const c = useTokens().c;
  return (
    <col w={44} h="full" scrollY gap={1}>
      {values.map((v) => (
        <row key={v} h={26} center radius={radius.sm} fill={v === selected ? c.selectFill : undefined} hover={v === selected ? undefined : mix(c.foreground, 7, "transparent")} onPress={() => onPick(v)}>
          <text {...OPTION_TEXT} color={v === selected ? c.selectText : c.foreground}>
            {v}
          </text>
        </row>
      ))}
    </col>
  );
}
