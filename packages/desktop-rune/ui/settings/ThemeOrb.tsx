import { useMemo } from "react";
import { BASE_POSITIONS, FALLBACK_BACKGROUND, buildGradientPalette, parseThemeColor, resolveThemeColors, type GradientColor, type Theme } from "@stella/theme";
import type { Radial } from "../rune";
import { hex, radius } from "../theme";

const ORB_BLOB_ALPHA = 0.92;
const ORB_BLOB_EXTENT = 0.62;
const ORB_GRADIENT_COLOR: GradientColor = "strong";
const ZERO_ABS = { left: 0, top: 0 } as const;

type OrbPaint = { bg: string; radials: readonly Radial[] };

const ORB_CACHE_MAX = 64;
const orbCache = new Map<string, OrbPaint>();

function orbPaint(theme: Theme, isDark: boolean, size: number): OrbPaint {
  const { colors, flat } = resolveThemeColors(theme, isDark);
  const dark = theme.forcedMode ? theme.forcedMode === "dark" : isDark;
  const key = `${theme.id}|${dark ? 1 : 0}|${flat ? 1 : 0}|${size}|${colors.background}|${colors.primary}|${colors.interactive}|${colors.success}|${colors.warning}|${colors.info}`;
  const cached = orbCache.get(key);
  if (cached) {
    orbCache.delete(key);
    orbCache.set(key, cached);
    return cached;
  }

  const base = parseThemeColor(colors.background) ?? FALLBACK_BACKGROUND;
  const bg = hex(`rgb(${base.r}, ${base.g}, ${base.b})`);
  if (flat) {
    const result: OrbPaint = { bg, radials: [] };
    if (orbCache.size >= ORB_CACHE_MAX) {
      const oldest = orbCache.keys().next().value;
      if (oldest !== undefined) orbCache.delete(oldest);
    }
    orbCache.set(key, result);
    return result;
  }
  const palette = buildGradientPalette(colors, dark, ORB_GRADIENT_COLOR);
  // Pre-reversed paint order with pre-built Radial prop objects so renders allocate nothing.
  const radials: Radial[] = [];
  for (let index = BASE_POSITIONS.length - 1; index >= 0; index--) {
    const pos = BASE_POSITIONS[index]!;
    const { r, g, b } = palette[index % palette.length]!;
    const farthest = Math.hypot(Math.max(pos.x, 1 - pos.x) * size, Math.max(pos.y, 1 - pos.y) * size);
    radials.push({
      center: [pos.x, pos.y],
      radius: farthest,
      stops: [
        [0, hex(`rgba(${r}, ${g}, ${b}, ${ORB_BLOB_ALPHA})`)],
        [ORB_BLOB_EXTENT, hex(`rgba(${r}, ${g}, ${b}, 0)`)],
      ],
    });
  }
  const result: OrbPaint = { bg, radials };
  if (orbCache.size >= ORB_CACHE_MAX) {
    const oldest = orbCache.keys().next().value;
    if (oldest !== undefined) orbCache.delete(oldest);
  }
  orbCache.set(key, result);
  return result;
}

/** desktop-ui's theme swatch: the theme's background under its gradient blobs, as a circle inset 2px inside its button. */
export function ThemeOrb({ theme, isDark, size = 20, inset = 3 }: { theme: Theme; isDark: boolean; size?: number; inset?: number }) {
  const paint = useMemo(() => orbPaint(theme, isDark, size), [theme, isDark, size]);
  const abs = useMemo(() => ({ left: inset, top: inset }), [inset]);
  return (
    <box absolute={abs} w={size} h={size} radius={radius.full} clip={size / 2} fill={paint.bg} inert>
      {paint.radials.map((radial, i) => (
        <box key={i} absolute={ZERO_ABS} w={size} h={size} radial={radial} />
      ))}
    </box>
  );
}
