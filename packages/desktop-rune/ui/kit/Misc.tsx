import { createContext, useContext, useMemo, type ReactNode } from "react";
import { sampleWorkingDots, WORKING_DOTS_CYCLE_MS, WORKING_DOTS_STAGGER, workingDotsReducedOpacity } from "@stella/contracts/working-dots-bounce";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import { derive, font, fontSize, look, mix, mixOklch, radius, useTokens } from "../theme";
import { Button } from "./Button";
import { Segmented } from "./Segmented";
import { Icon, Icons, type IconData } from "./icons";
import type { Frame, Loop } from "../rune";
import { MotifArt, type EmptyStateMotif } from "./empty-state/MotifArt";
import { StellaCharacter } from "./StellaCharacter";
import { useMarkInk } from "./mark-ink";

export type TabItem<T extends string = string> = { value: T; label: string; icon?: IconData; disabled?: boolean };

/** Tabs that switch what is shown below them: the kit `Segmented` control as a tablist. `large` is the 28 tall size. */
export function Tabs<T extends string = string>({ id, value, onValueChange, items, large = false, label }: { id: string; value: T; onValueChange: (v: T) => void; items: ReadonlyArray<TabItem<T>>; large?: boolean; label?: string }) {
  return <Segmented id={id} role="tablist" value={value} onValueChange={onValueChange} items={items} size={large ? "md" : "sm"} label={label} />;
}

const AVATAR = {
  small: { box: 20, size: 12, lh: 12 },
  normal: { box: 24, size: 18, lh: 24 },
  large: { box: 32, size: 20, lh: 32 },
} as const;

/** desktop-ui's `Avatar`: an image, or the fallback's first letter in mono caps on the primary colour. */
export function Avatar({ id, fallback, src, background, foreground, size = "normal" }: { id?: string; fallback: string; src?: string; background?: string; foreground?: string; size?: keyof typeof AVATAR }) {
  const t = useTokens();
  const s = AVATAR[size];
  if (src) return <image id={id} src={src} fit="cover" w={s.box} h={s.box} radius={radius.sm} />;
  return (
    <box id={id} w={s.box} h={s.box} center shrink={false} radius={radius.sm} border={t.c.border} fill={background ?? t.c.primary}>
      <text mono size={s.size} weight={500} lineHeight={s.lh} textCase="upper" color={foreground ?? t.c.primaryForeground}>
        {fallback.slice(0, 1)}
      </text>
    </box>
  );
}

const KEYBIND_TEXT = look(fontSize.xs, font.emphasisWeight);

/** desktop-ui's `Keybind`: each key in a small muted cap, joined by "+". */
export function Keybind({ keys }: { keys: string | string[] }) {
  const t = useTokens();
  const list = Array.isArray(keys) ? keys : [keys];
  return (
    <row gap={2} align="center">
      {list.map((k, i) => (
        <row key={i} gap={2} align="center">
          <box minW={18} h={18} px={4 + 1} center radius={radius.sm} fill={t.c.muted} border={t.c.border}>
            <text {...KEYBIND_TEXT} lineHeight={fontSize.xs} color={t.c.mutedForeground}>
              {k}
            </text>
          </box>
          {i < list.length - 1 ? (
            <text size={fontSize["2xs"]} lineHeight={15} color={t.c.mutedForeground}>
              +
            </text>
          ) : null}
        </row>
      ))}
    </row>
  );
}

let bounce: Frame[] | null = null;
let fade: Frame[] | null = null;
const dotLoopCache = new Map<string, readonly Loop[]>();
const DOT_ORIGIN: [number, number] = [0.5, 1];

function dotFrames(dot: number, reduced: boolean): Frame[] {
  if (reduced) {
    return (fade ??= Array.from({ length: 25 }, (_, i) => ({ at: i / 24, opacity: workingDotsReducedOpacity(i / 24) })));
  }
  bounce ??= sampleWorkingDots().map((f, i, all) => ({ at: i / (all.length - 1), y: -f.lift, scaleX: f.scaleX, scaleY: f.scaleY }));
  return bounce.map((f) => ({ ...f, y: (f.y ?? 0) * dot }));
}

function dotLoops(size: number, reduced: boolean): readonly Loop[] {
  const key = `${size}:${reduced ? 1 : 0}`;
  let hit = dotLoopCache.get(key);
  if (!hit) {
    const period = WORKING_DOTS_CYCLE_MS / 1000;
    const frames = dotFrames(size, reduced);
    hit = [0, 1, 2].map((slot) => ({
      kind: "sequence" as const,
      essential: true,
      period,
      delay: slot * WORKING_DOTS_STAGGER * period,
      ease: "linear" as const,
      frames,
      origin: DOT_ORIGIN,
    }));
    dotLoopCache.set(key, hit);
  }
  return hit;
}

/** desktop-ui's `WorkingDots`: three dots hopping in turn (squash and stretch from @stella/contracts), or fading under reduced motion. */
export function WorkingDots({ id, size = 6, gap = 4, color, label, reducedMotion = false }: { id?: string; size?: number; gap?: number; color?: string; label?: string; reducedMotion?: boolean }) {
  const t = useTokens();
  const loops = dotLoops(size, reducedMotion);
  return (
    <row id={id} gap={gap} align="center" h={size * 2.4} label={label} role="status">
      {loops.map((loop, slot) => (
        <box
          key={slot}
          w={size}
          h={size}
          radius={size / 2}
          fill={color ?? t.c.textWeak}
          loop={loop}
        />
      ))}
    </row>
  );
}

/** desktop-ui's `ManualCopyField`: a small read-only field, focused and selected, for when the clipboard is unavailable. */
export function ManualCopyField({ id, value, label }: { id: string; value: string; label: string }) {
  const t = useTokens();
  const f = derive(t, "manual-copy", (t) => ({ fill: mix(t.c.foreground, 7, "transparent"), focus: mix(t.c.foreground, 10, "transparent"), sel: mix(t.c.primary, 35, "transparent") }));
  return (
    <box w="full" maxW={352} h={22} px={6} radius={5} fill={f.fill} align="center" title={label}>
      <input
        id={id}
        value={value}
        readOnly
        selectOnFocus
        autoFocus
        spellcheck={false}
        label={label}
        w="full"
        size={fontSize.xs}
        color={t.c.foreground}
        selectionColor={f.sel}
      />
    </box>
  );
}

const RetainedActive = createContext(true);

export const useRetainedSurfaceActive = () => useContext(RetainedActive);

const LAYERED_ABS = { left: 0, top: 0, right: 0, bottom: 0 } as const;

/** desktop-ui's `RetainedSurface`: stays mounted while hidden (not drawn, not hit, not announced), so returning to it is instant. `layered` stacks it over its siblings instead of beside them. */
export function RetainedSurface({ id, active, children, grow, layered, instant }: { id?: string; active: boolean; children: ReactNode; grow?: number; layered?: boolean; instant?: boolean }) {
  const shown = useRetainedSurfaceActive() && active;
  return (
    <col id={id} hidden={!active} instant={instant} enter={instant ? "none" : undefined} grow={grow} w="full" minH={0} absolute={layered ? LAYERED_ABS : undefined}>
      <RetainedActive.Provider value={shown}>{children}</RetainedActive.Provider>
    </col>
  );
}

const Covered = createContext(false);

/** Whether something opaque (the expanded viewer, the tab stage) sits over this surface: it is laid out and
 *  drawn underneath, but nobody sees it, so live content (a View's animation frames) can wait. */
export const useSurfaceCovered = () => useContext(Covered);

/** Marks its content as covered while `covered`, on top of any cover around it. Unlike `RetainedSurface`
 *  it changes nothing on screen: the content stays drawn, so the cover can animate away over it. */
export function CoveredSurface({ covered, children }: { covered: boolean; children: ReactNode }) {
  const outer = useSurfaceCovered();
  return <Covered.Provider value={outer || covered}>{children}</Covered.Provider>;
}

const monoMarks = new Map<string, IconData>();

/** The mark in one ink: its body in `currentColor` with the eyes cut through (even-odd), the gradient and core light dropped. */
function monoMark(icon: IconData): IconData {
  let hit = monoMarks.get(icon.name);
  if (!hit) {
    const g = /^<g[^>]*>/.exec(icon.body)?.[0] ?? "<g>";
    const paths = [...icon.body.matchAll(/<path d="([^"]*)" fill="([^"]*)"/g)].map((m) => ({ d: m[1]!, fill: m[2]! }));
    const body = paths.find((p) => p.fill === "url(#R0-ink)");
    const eyes = paths.filter((p) => p.fill === "#fff");
    hit = body ? { name: `${icon.name}@mono`, view: icon.view, body: `${g}<path d="${[body.d, ...eyes.map((e) => e.d)].join(" ")}" fill="currentColor" fill-rule="evenodd"></path></g>` } : icon;
    monoMarks.set(icon.name, hit);
  }
  return hit;
}

/** Stella's star mark: the small cut at 20pt and under, the full one with its core light above. On a filled control (a primary pill) it draws in that control's ink. */
export function StellaMark({ id, size = 16, label }: { id?: string; size?: number; label?: string }) {
  const ink = useMarkInk();
  const icon = size <= 20 ? Icons.mark.stellaSmall : Icons.mark.stella;
  return ink ? <Icon id={id} icon={monoMark(icon)} size={size} color={ink} title={label} /> : <Icon id={id} icon={icon} size={size} title={label} />;
}

/** Manrope's `ch` (the width of "0") per pixel of font size, for desktop-ui's `ch` max-widths. */
export const MANROPE_CH = 0.61;

const MARK_SPOT: Partial<Record<EmptyStateMotif, [number, number]>> = {
  files: [0, 15],
  mail: [0, 15],
  inbox: [0, 2],
  views: [18, 17],
  browser: [16, 17],
  unavailable: [17, 16],
  preview: [17, 16],
  blank: [17, 16],
  changes: [17, 16],
  trash: [0, 6],
};

function makeMarkSweep(art: number): Loop {
  return {
    kind: "sequence",
    period: 7,
    ease: "linear",
    frames: Array.from({ length: 25 }, (_, i) => {
      const p = (1 - Math.cos((2 * Math.PI * i) / 24)) / 2;
      return { at: i / 24, x: art * (-0.04 + 0.08 * p), y: -art * 0.02 * p };
    }),
  };
}

function makeMarkPeek(art: number): Loop {
  return {
    kind: "sequence",
    period: 6,
    ease: "linear",
    frames: Array.from({ length: 25 }, (_, i) => {
      const p = (1 - Math.cos((2 * Math.PI * i) / 24)) / 2;
      return { at: i / 24, y: -art * 0.032 * p };
    }),
  };
}

export type EmptyStateAction = { label: string; onClick: () => void; icon?: IconData };

const EMPTY_ENTER = { opacity: 0, y: 6, dur: 0.36 } as const;
const EMPTY_TITLE_COMPACT = look(fontSize.base, 600, { lh: 1.28, em: -0.014 });
const EMPTY_TITLE_REGULAR = look(fontSize.xl, 600, { lh: 1.28, em: -0.014 });
const EMPTY_DETAIL_TEXT = look(fontSize.xs, 500, { lh: 1.6 });
const EMPTY_BODY_COMPACT = look(fontSize.sm, font.sansWeight, { lh: 1.45 });
const EMPTY_BODY_REGULAR = look(fontSize.base, font.sansWeight, { lh: 1.45 });

/** Rune's `EmptyState`: native GPU motif art around the live Stella mark, then concise copy and optional actions. */
export function EmptyState({
  id = "empty-state",
  motif,
  title,
  body,
  detail,
  action,
  secondaryAction,
  size = "regular",
  live = true,
  searching = false,
}: {
  id?: string;
  motif: EmptyStateMotif;
  title: string;
  body?: string;
  detail?: string;
  action?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  size?: "regular" | "compact";
  live?: boolean;
  searching?: boolean;
}) {
  const t = useTokens();
  // Motion runs only when the surface is actually on screen and Reduce motion allows it:
  // hidden retained tabs, covered surfaces, minimized windows, and reduced-motion users pay zero frames.
  const shown = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const windowVisible = useDocumentVisible();
  const reducedMotion = useReducedMotion();
  const animate = live && shown && !covered && windowVisible && !reducedMotion;
  const compact = size === "compact";
  const art = compact ? 96 : 140;
  const mark = Math.round((compact ? 38 : 54) * (motif === "search" ? 0.78 : 1));
  const spot = MARK_SPOT[motif] ?? [0, 0];
  const detailFill = derive(t, "empty-detail", (t) => mixOklch(t.c.foreground, 5, "transparent"));
  const markLoop = useMemo(() => {
    if (!animate) return undefined;
    if (motif === "search") return makeMarkSweep(art);
    if (motif === "trash") return makeMarkPeek(art);
    return undefined;
  }, [animate, art, motif]);
  return (
    <col
      id={id}
      role="status"
      grow={1}
      minH={0}
      align="center"
      justify="center"
      pt={compact ? 18 : 28}
      px={compact ? 16 : 24}
      pb={compact ? 22 : 36}
      enter={reducedMotion ? "none" : EMPTY_ENTER}
    >
      <box w={art} h={art} shrink={false} inert>
        <MotifArt id={`${id}-back`} motif={motif} layer="back" art={art} live={animate} />
        <box
          absolute={{ left: (art * spot[0]) / 100, top: (art * spot[1]) / 100 }}
          w={art}
          h={art}
          center
          loop={markLoop}
        >
          <StellaCharacter size={mark} state={searching ? "searching" : "idle"} eyeColor={t.c.surfaceBase} paused={!animate} />
        </box>
        <MotifArt id={`${id}-front`} motif={motif} layer="front" art={art} live={animate} />
      </box>
      <col align="center" gap={compact ? 4 : 6} maxW="100%" mt={compact ? 10 : 16}>
        <text {...(compact ? EMPTY_TITLE_COMPACT : EMPTY_TITLE_REGULAR)} color={t.c.textStrong} textAlign="center" balance>
          {title}
        </text>
        {detail ? (
          <box px={10} py={2} radius={999} fill={detailFill} maxW={240}>
            <text {...EMPTY_DETAIL_TEXT} color={t.c.textBase} truncate title={detail}>
              {detail}
            </text>
          </box>
        ) : null}
        {body ? (
          <text {...(compact ? EMPTY_BODY_COMPACT : EMPTY_BODY_REGULAR)} color={t.c.textWeak} maxW={34 * MANROPE_CH * (compact ? fontSize.sm : fontSize.base)} textAlign="center" balance>
            {body}
          </text>
        ) : null}
      </col>
      {action || secondaryAction ? (
        <row gap={8} mt={compact ? 14 : 18} wrap justify="center">
          {[action, secondaryAction].filter(Boolean).map((a, i) => (
            <Button key={i} id={`${id}-action-${i}`} variant={i === 0 && action ? "primary" : "secondary"} size="md" icon={a!.icon} onPress={a!.onClick}>
              {a!.label}
            </Button>
          ))}
        </row>
      ) : null}
    </col>
  );
}
