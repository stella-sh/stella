// Password fields on Android binaries that show them as plain text (up to 1.3.0: NativeFields.kt loses
// the platform's dots when it makes the field single-line). The field's own text is drawn see-through
// and the dots are drawn here, under it. Both are in the same fixed-width face, one dot per character,
// so the field's own cursor and taps land where the dots are. Newer binaries say `secureDots`.

import { createElement, useId, useState } from "react";
import { rune } from "../../desktop-rune/ui/chat/engine";
import { font } from "../../desktop-rune/ui/theme/scale";
import type { InputProps } from "../../desktop-rune/host/rune-jsx/props";

const env = typeof __native === "undefined" ? undefined : __native.env;
const ANDROID = env?.platform === "android";
/** Dots are drawn here unless the app says it draws them: anything unsure counts as an older one. */
const DRAWS_DOTS = ANDROID && env?.secureDots !== true;

const SEE_THROUGH = "#00000000";
/** The fixed-width face's advance, in ems. */
const ADVANCE = 0.6;
const RTL = /^[^\p{L}]*[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}]/u;

/** What places the field among its neighbours; the rest is the field's own. */
const PLACE = ["w", "minW", "maxW", "h", "minH", "maxH", "grow", "shrink", "basis", "selfAlign", "m", "mx", "my", "mt", "mr", "mb", "ml", "opacity"] as const;

type Loose = Record<string, unknown>;
const h = createElement as unknown as (type: string, props: Loose | null, ...children: unknown[]) => ReturnType<typeof createElement>;
const pt = (...of: unknown[]): number => (of.find((v) => typeof v === "number") as number | undefined) ?? 0;

function SecureInput(props: InputProps & { id?: string }) {
  const made = useId();
  const id = props.id ?? `secure-${made}`;
  const [typed, setTyped] = useState("");
  const [room, setRoom] = useState(0);
  const [scale, setScale] = useState(1);
  const p = props as Loose;
  const value = props.value ?? typed;
  const count = [...value].length;
  const size = props.size ?? 14;
  const left = pt(p.pl, p.px, p.pad);
  const right = pt(p.pr, p.px, p.pad);

  // A long password sits closer together instead of scrolling, which the dots couldn't follow. The
  // room is made in steps, ahead of the typing, so the field isn't set up again at every letter.
  const width = room - left - right;
  let fits = Math.floor(width / (ADVANCE * size * scale));
  let tracking = 0;
  if (width > 0 && count + 3 > fits) {
    while (count + 3 > fits) fits = Math.ceil(fits * 1.4) + 1;
    tracking = width / fits / scale - ADVANCE * size;
  }

  const place: Loose = {};
  const own: Loose = {};
  for (const [name, v] of Object.entries(p)) ((PLACE as readonly string[]).includes(name) ? place : own)[name] = v;
  // From the start where there is no placeholder to show in its own face: the field isn't set up again at the first letter.
  const letters = count > 0 || !props.placeholder ? { family: font.mono, weight: 400, tracking } : null;
  const field = h("input", {
    ...own,
    id,
    placeholder: props.placeholder ?? "",
    placeholderColor: props.placeholderColor ?? props.color,
    color: SEE_THROUGH,
    ...letters,
    w: "full",
    minW: 0,
    ...(place.h === undefined ? { minH: place.minH } : { h: "full" }),
    onInput: (next: string) => {
      setTyped(next);
      props.onInput?.(next);
    },
    // Selected text could be copied, which Android then shows: the selection closes at once.
    onSelection: (at: { start: number; end: number }) => {
      if (at.start !== at.end) void rune().input.select(id, at.end, at.end);
      props.onSelection?.(at);
    },
  });
  const dots =
    count > 0
      ? h(
          "row",
          { absolute: { left, right, top: 0, bottom: 0 }, align: "center", justify: p.dir === "rtl" || RTL.test(value) ? "end" : "start", inert: true },
          h(
            "text",
            {
              ...letters,
              size,
              lineHeight: props.lineHeight,
              color: props.color,
              nowrap: true,
              shrink: false,
              onSize: (s: { w: number }) => {
                const drawn = s.w / (count * (ADVANCE * size + tracking));
                if (count > 3 && Math.abs(drawn - scale) > 0.04) setScale(drawn);
              },
            },
            "\u2022".repeat(count),
          ),
        )
      : null;
  return h("col", { ...place, onSize: (s: { w: number }) => setRoom(s.w) }, dots, field);
}

type Jsx = (type: unknown, props: Loose, ...rest: unknown[]) => unknown;

/** React's `jsx` with the phone's text fields as this binary needs them. */
export const forFields = <T,>(jsx: T): T => {
  if (!ANDROID) return jsx;
  const make = jsx as Jsx;
  return ((type: unknown, props: Loose, ...rest: unknown[]) => {
    if (type !== "input") return make(type, props, ...rest);
    if (props.secure && DRAWS_DOTS) return make(SecureInput, props, ...rest);
    // Up to 1.3.0 a field without a placeholder showed the word "null".
    return make(type, props.placeholder == null ? { ...props, placeholder: "" } : props, ...rest);
  }) as T;
};