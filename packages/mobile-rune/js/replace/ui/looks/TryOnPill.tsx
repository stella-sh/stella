import type { IconData } from "../../../../../desktop-rune/ui/kit";
export const TRY_ON_MATCH = "look-try-on";
export const lookNameKey = (_id: string | null) => "app.looks.names.original";
export type TryOnMenu = { menuOpen: boolean; setMenuOpen: (open: boolean) => void };

/** Desktop Looks try-on pill (unreachable on phone). */
export function TryOnRow(_menu: TryOnMenu) {
  return null;
}

/** The Starter chips' "more" chevron (the phone has no Looks try-on pill, but the chevron is shared). */
export const CHEVRON_UP: IconData = {
  name: "look-try-on/chevron-up",
  view: 24,
  body: '<path d="m6.5 14.75 5.5-5.5 5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
};
