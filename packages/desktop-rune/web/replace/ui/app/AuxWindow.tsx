import type { WindowSnapshot } from "../../../../host/platform/browser-window";

/**
 * The page is the web's only window: web/entry.ts gives the UI no `stella.host`, so ui/app/Root.tsx
 * draws the full shell alone and never an overlay or companion window. This keeps their surfaces
 * (realtime voice, Show Stella, region capture, companion) out of the page's boot bundle.
 */
export function AuxWindow(_props: { snapshot: WindowSnapshot }) {
  return null;
}
