import { useEffect, useState } from "react";
import { useReducedMotion } from "@/shared/lib/interface-preferences";

// The original LiveTranscript entrance: only words after the common word
// prefix are new. An append must not restart a word that's still fading in.
const WORD_IN_MS = 220;
type Arrival = { start: number; end: number; at: number };

function revise(previous: string, text: string, fading: Arrival[], now: number) {
  if (!text) return [];
  const old = previous.matchAll(/\S+/g);
  let changed = text.length;
  for (const word of text.matchAll(/\S+/g)) {
    const before = old.next().value;
    if (before?.[0] !== word[0] || before.index !== word.index) {
      changed = word.index;
      break;
    }
  }
  const next: Arrival[] = [];
  for (const part of fading) {
    if (part.start < changed && now - part.at < WORD_IN_MS) next.push({ ...part, end: Math.min(changed, part.end) });
  }
  if (changed < text.length) next.push({ start: changed, end: text.length, at: now });
  return next;
}

// Desktop's cubic-bezier(.22,1,.36,1) and the phone's Animated.timing
// default, in-out ease (.42,0,1,1), from the pre-Rune recording bars.
function opacity(progress: number, phone: boolean) {
  const reverse = phone && progress > 0.5;
  const x = phone ? (reverse ? 1 - progress : progress) * 2 : progress;
  const x1 = phone ? 0.42 : 0.22;
  const x2 = phone ? 1 : 0.36;
  let lo = 0, hi = 1;
  for (let i = 0; i < 12; i++) {
    const t = (lo + hi) / 2;
    if (3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3 < x) lo = t;
    else hi = t;
  }
  if (!phone) return 1 - (1 - lo) ** 3;
  const y = lo * lo * (3 - 2 * lo) / 2;
  return reverse ? 1 - y : y;
}

export function useDictationInk(partial: string, value: string, phone = false) {
  const still = useReducedMotion();
  const text = !still && value.endsWith(partial) ? partial : "";
  const [ink, setInk] = useState<{ text: string; fading: Arrival[] }>({ text: "", fading: [] });
  const [, tick] = useState(0);
  const now = performance.now();
  if (ink.text !== text) setInk({ text, fading: revise(ink.text, text, ink.fading, now) });
  useEffect(() => {
    const last = ink.fading.at(-1);
    if (!last) return;
    let frame = requestAnimationFrame(function draw() {
      tick((n) => n + 1);
      if (performance.now() - last.at < WORD_IN_MS) frame = requestAnimationFrame(draw);
    });
    return () => cancelAnimationFrame(frame);
  }, [ink]);
  const offset = value.length - text.length;
  return ink.fading.flatMap(({ start, end, at }) => {
    const progress = (now - at) / WORD_IN_MS;
    return progress >= 1 ? [] : [{ start: offset + start, end: offset + end, strength: opacity(progress, phone) }];
  });
}

type Ink = ReturnType<typeof useDictationInk>;

// Keep the editable field in charge of the value, wrapping, keyboard and
// selection. Each arriving run gets its own paint layer: laying out the same
// transparent surroundings keeps line breaks and shaping intact as it rises.
export function DictationInk({ value, ink, color, text, pt = 0, pb = 0, px = 0, maxH, phone = false }: {
  value: string;
  ink: Ink;
  color: string;
  text: { size: number; lineHeight: number; tracking: number };
  pt?: number;
  pb?: number;
  px?: number;
  maxH?: number;
  phone?: boolean;
}) {
  const runs: { t: string; arrival?: Ink[number] }[] = [];
  let offset = 0;
  for (const part of ink) {
    if (part.start > offset) runs.push({ t: value.slice(offset, part.start) });
    runs.push({ t: value.slice(part.start, part.end), arrival: part });
    offset = part.end;
  }
  if (offset < value.length) runs.push({ t: value.slice(offset) });
  // Shipped phone fields have a single foreground colour, so Rune paints
  // their settled words too. Desktop keeps those in the editor itself.
  const layers = phone ? [undefined, ...ink] : ink;
  return <>{layers.map((part) => {
    const strength = part?.strength ?? 1;
    const rise = 2 * (1 - strength);
    return (
      <col key={part?.start ?? "stable"} absolute={{ left: px, right: px, top: pt + rise }}
        maxH={maxH && maxH - pt - pb} justify="end" clip={0} inert exit="none"
        opacity={strength} blur={phone ? undefined : rise}>
        <text {...text} color={color} w="full" shrink={false}
          spans={runs.map(({ t, arrival }) => ({ t, c: arrival === part ? color : "transparent" }))} />
      </col>
    );
  })}</>;
}
