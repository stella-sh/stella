/**
 * desktop-ui declares its radii in Tailwind's `@theme inline`, which emits no CSS variables, so a
 * plain `var(--radius-*)` without a fallback draws square corners there (assistant bubbles, code
 * blocks, the empty-state detail chip). Those places use this.
 */
export const radiusUnset = 0;

export const radius = { xs: 4, sm: 6, md: 8, lg: 10, xl: 12, "2xl": 14, "3xl": 18, "4xl": 24, full: 9999 } as const;

export const fontSize = { "2xs": 10, xs: 11, sm: 12, base: 13, md: 14, lg: 15, xl: 17, "2xl": 20, "3xl": 24, "4xl": 32 } as const;

export const space = { 1: 4, 1.5: 6, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24 } as const;

export const weight = { light: 300, regular: 400, medium: 500, semibold: 600, bold: 700 } as const;

export const lineHeight = { tight: 1.2, normal: 1.45 } as const;

export const font = {
  sans: "Manrope",
  mono: "IBM Plex Mono",
  display: "Mona Sans",
  sansTrackingEm: -0.01,
  sansWeight: 400,
  emphasisWeight: 600,
} as const;

export const APP_TRACKING = fontSize.lg * font.sansTrackingEm;

export const layer = { selectionChip: 1300, preview: 9000, popover: 9999, menu: 10000, dialog: 10100, lightbox: 10200, chrome: 10250, toast: 10300, contextMenu: 10400 } as const;

export type TextLook = { size: number; weight: number; lineHeight: number; tracking: number; family?: string };

export function look(size: number, weightValue: number, opts: { lh?: number; em?: number; family?: string } = {}): TextLook {
  const em = opts.em ?? font.sansTrackingEm;
  return {
    size,
    weight: weightValue,
    lineHeight: Math.round(size * (opts.lh ?? lineHeight.normal) * 100) / 100,
    tracking: Math.round(size * em * 1000) / 1000,
    ...(opts.family ? { family: opts.family } : {}),
  };
}
