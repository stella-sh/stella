import { memo, useState, type ReactNode } from "react";
import { solidEdge, type Material } from "../../kit/legible-glass";
import { Icon, Icons, type IconData } from "../../kit";
import { alpha, derive, look, mix, mixOklch, useTokens, type Tokens } from "../../theme";

const stroke = (body: string, width = 1.7) => `<g fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${body}</g>`;

export const ICONS = {
  rail: { name: "studio/rail", view: 24, body: stroke(`<rect x="3.5" y="4.5" width="17" height="15" rx="3.5"/><path d="M9.5 4.5v15"/>`) },
  tasks: { name: "studio/tasks", view: 24, body: stroke(`<path d="M12 3.4 3.6 7.7 12 12l8.4-4.3L12 3.4z"/><path d="m3.6 12 8.4 4.3 8.4-4.3"/><path d="m3.6 16.3 8.4 4.3 8.4-4.3"/>`) },
  apps: { name: "studio/apps", view: 24, body: stroke(`<rect x="3.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.75"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.75"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.75"/>`) },
  open: { name: "studio/open", view: 24, body: stroke(`<path d="M8 16 16.5 7.5"/><path d="M9.5 7.5h7v7"/>`, 1.8) },
} satisfies Record<string, IconData>;

/** The rail's colours and its panel material: Liquid Glass, or an opaque panel under Reduce Transparency. */
export function studioLook(t: Tokens) {
  return derive(t, "look-studio", (k) => {
    const tint = k.dark ? mix(k.c.overlaySurface, 46, k.c.background) : mix(k.c.background, 96.5, k.c.foreground);
    const edge = k.dark ? alpha(k.c.border, 0.9) : alpha(k.c.border, 0.7);
    const shadows = k.dark
      ? [{ x: 0, y: 1, blur: 2, spread: 0, color: "rgba(0,0,0,0.28)" }, { x: 0, y: 10, blur: 28, spread: -12, color: "rgba(0,0,0,0.42)" }]
      : [{ x: 0, y: 1, blur: 2, spread: 0, color: "rgba(0,0,0,0.04)" }, { x: 0, y: 10, blur: 28, spread: -14, color: "rgba(0,0,0,0.12)" }];
    const panel: Material = k.material.solid
      ? { fill: tint, border: solidEdge(k), shadows }
      : {
          fx: { glass: { bevel: 12, depth: 26, dispersion: 0.008, magnification: 1.01, frost: 0.22, frostSigma: 24, perceptual: true, saturation: k.dark ? 1.9 : 1.6, rim: k.dark ? 0.8 : 0.75, shadow: 0, veil: k.dark ? 0.8 : 0.74, adapt: 0.12, tint, interactive: false } },
          border: edge,
          shadows,
        };
    return {
      panel,
      hover: mixOklch(k.c.foreground, k.dark ? 7 : 5, "transparent"),
      press: mixOklch(k.c.foreground, k.dark ? 11 : 8, "transparent"),
      active: mixOklch(k.c.foreground, k.dark ? 10.5 : 8, "transparent"),
      field: mixOklch(k.c.foreground, k.dark ? 6 : 4.5, "transparent"),
      fieldHover: mixOklch(k.c.foreground, k.dark ? 9 : 7, "transparent"),
      rule: k.dark ? alpha(k.c.border, 0.7) : alpha(k.c.border, 0.6),
      head: mixOklch(k.c.foreground, k.dark ? 52 : 56, "transparent"),
      count: mixOklch(k.c.foreground, k.dark ? 34 : 38, "transparent"),
      quiet: mixOklch(k.c.foreground, k.dark ? 38 : 42, "transparent"),
      grip: mixOklch(k.c.foreground, k.dark ? 30 : 24, "transparent"),
    };
  });
}

export const ROW_H = 28;
export const ROW_RADIUS = 7;
const ROW_TEXT = look(13, 450, { lh: 1.3, em: -0.004 });
const META_TEXT = look(11.5, 450, { lh: 1.3, em: 0.004 });
const HEAD_TEXT = look(11.5, 600, { lh: 1.3, em: 0.012 });
const QUIET_TEXT = look(12.5, 400, { lh: 1.35 });

/** One line of the rail: an icon, a title and what there is to say about it at the far end. */
export const RailRow = memo(function RailRow({
  id,
  icon,
  glyph,
  title,
  meta,
  lit = false,
  onPress,
}: {
  id: string;
  icon?: IconData;
  /** The row's own drawing in the icon's place (a file-kind icon). */
  glyph?: (color: string) => ReactNode;
  title: string;
  meta?: string;
  /** Shown or open right now. */
  lit?: boolean;
  onPress: () => void;
}) {
  const t = useTokens();
  const l = studioLook(t);
  const iconColor = lit ? t.c.textStrong : t.c.textWeak;
  return (
    <row
      id={id}
      role="button"
      label={title}
      focusable
      noWindowDrag
      w="full"
      h={ROW_H}
      px={8}
      gap={9}
      align="center"
      shrink={false}
      radius={ROW_RADIUS}
      fill={lit ? l.active : undefined}
      hoverFill={lit ? l.active : l.hover}
      pressFill={l.press}
      hoverGroup
      focusRing={{ width: 2, offset: -1, color: t.c.ring, radius: ROW_RADIUS }}
      motion={{ dur: 0.12 }}
      onPress={onPress}
    >
      <box w={16} h={16} center shrink={false}>
        {glyph ? glyph(iconColor) : <Icon icon={icon ?? Icons.stella.File} size={15} strokeWidth={1.65} color={iconColor} hoverColor={t.c.textStrong} />}
      </box>
      <text {...ROW_TEXT} weight={lit ? 550 : 450} color={lit ? t.c.textStrong : t.c.textBase} hoverColor={t.c.textStrong} grow={1} shrink minW={0} nowrap truncate>
        {title}
      </text>
      {meta ? (
        <text {...META_TEXT} color={l.quiet} shrink={false} nowrap>
          {meta}
        </text>
      ) : null}
    </row>
  );
});

/** A shortcut written beside what it does. */
export function KeyHint({ children }: { children: string }) {
  const l = studioLook(useTokens());
  return (
    <text {...META_TEXT} color={l.count} shrink={false} nowrap inert>
      {children}
    </text>
  );
}

/** The line at a list's end that leads to all of it. */
export function MoreRow({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  const t = useTokens();
  const l = studioLook(t);
  return (
    <row id={id} role="button" label={label} focusable noWindowDrag w="full" h={26} pl={33} pr={8} align="center" shrink={false} radius={ROW_RADIUS} hoverFill={l.hover} pressFill={l.press} hoverGroup focusRing={{ width: 2, offset: -1, color: t.c.ring, radius: ROW_RADIUS }} motion={{ dur: 0.12 }} onPress={onPress}>
      <text {...META_TEXT} size={12} color={l.quiet} hoverColor={t.c.textStrong} nowrap truncate>
        {label}
      </text>
    </row>
  );
}

/** What a section says while it holds nothing: one quiet line where its rows would start. */
export function QuietLine({ id, children }: { id: string; children: string }) {
  const l = studioLook(useTokens());
  return (
    <row id={id} w="full" h={ROW_H} pl={8} pr={8} align="center" shrink={false}>
      <text {...QUIET_TEXT} color={l.quiet} nowrap truncate>
        {children}
      </text>
    </row>
  );
}

/**
 * A section's heading: pressing it folds the section, its count is live, and its action (where
 * all of it lives) shows under the pointer or the keyboard.
 */
export const SectionHead = memo(function SectionHead({
  id,
  label,
  count,
  open,
  busy = false,
  onToggle,
  action,
}: {
  id: string;
  label: string;
  count?: number;
  open: boolean;
  /** Something in the section is at work right now. */
  busy?: boolean;
  onToggle: () => void;
  action?: { label: string; onPress: () => void };
}) {
  const t = useTokens();
  const l = studioLook(t);
  const [within, setWithin] = useState(false);
  return (
    <row id={`studio-head-${id}`} w="full" h={28} align="center" shrink={false} hoverGroup onFocusWithin={setWithin}>
      <row
        id={`studio-fold-${id}`}
        role="button"
        label={label}
        expanded={open}
        focusable
        noWindowDrag
        grow={1}
        minW={0}
        h={24}
        pl={8}
        pr={6}
        gap={6}
        align="center"
        radius={6}
        pressFill={l.press}
        focusRing={{ width: 2, offset: -1, color: t.c.ring, radius: 6 }}
        onPress={onToggle}
      >
        <text {...HEAD_TEXT} color={l.head} hoverColor={t.c.textStrong} shrink minW={0} nowrap truncate>
          {label}
        </text>
        {count !== undefined && count > 0 ? (
          <text key={count} {...HEAD_TEXT} weight={500} color={busy ? t.c.textBase : l.count} shrink={false} nowrap enter={{ opacity: 0, y: 3, dur: 0.2, bounce: 0 }}>
            {count > 99 ? "99+" : String(count)}
          </text>
        ) : null}
        <box key={open ? "open" : "folded"} w={12} h={12} center shrink={false} enter={{ opacity: 0, dur: 0.16 }}>
          <Icon icon={open ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={10} strokeWidth={2} color={l.count} hoverColor={t.c.textBase} />
        </box>
      </row>
      {action ? (
        <box
          id={`studio-all-${id}`}
          role="button"
          label={action.label}
          title={action.label}
          focusable
          noWindowDrag
          w={24}
          h={24}
          center
          shrink={false}
          radius={6}
          hoverFill={l.hover}
          pressFill={l.press}
          hoverOpacity={within ? undefined : [0, 1]}
          opacity={within ? 1 : undefined}
          focusRing={{ width: 2, offset: -1, color: t.c.ring, radius: 6 }}
          motion={{ dur: 0.12 }}
          onPress={action.onPress}
        >
          <Icon icon={ICONS.open} size={14} color={t.c.textWeak} />
        </box>
      ) : null}
    </row>
  );
});
